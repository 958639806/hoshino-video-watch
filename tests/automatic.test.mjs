import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createAutomaticWatch } from "../automatic.js";

function target(key, value = `/qq/${key}.mp4`) {
  return { key, source: { kind: "file", value } };
}

test("automatic inspection starts in FIFO order with one active worker and reuses its result once", async () => {
  const calls = [];
  const auto = createAutomaticWatch((source, options, config, signal) =>
    new Promise(finish => calls.push({ source, options, config, signal, finish })));
  const a = target("a"), b = target("b");
  const config = { pythonPath: "test-python" };
  auto.prepare([a, b, a], config);
  const pending = auto.take(a, {}, config);
  assert.equal(auto.take(a, {}, config), undefined);
  assert.equal(auto.take(b, { start: 0 }, config), undefined);
  assert.equal(auto.take(b, { end: 2 }, config), undefined);
  assert.equal(auto.take(b, { frames: 9 }, config), undefined);
  await setImmediate();
  assert.deepEqual(calls.map(item => item.source), [a.source]);
  assert.deepEqual(calls[0].options, {});
  assert.equal(calls[0].config.pythonPath, "test-python");
  const aResult = { content: ["a"] };
  calls[0].finish(aResult);
  assert.equal(await pending, aResult);
  await setImmediate();
  assert.deepEqual(calls.map(item => item.source), [a.source, b.source]);
  const bResult = { content: ["b"] };
  calls[1].finish(bResult);
  await setImmediate();
  assert.equal(await auto.take(b, {}, config), bResult);
  auto.prepare([a, b], config);
  await setImmediate();
  assert.equal(calls.length, 2);
});

test("results are scoped to the bound message, source, and sampling config", async () => {
  const a = target("original"), b = target("other-message", a.source.value);
  const result = { content: ["actual inspection"] };
  const auto = createAutomaticWatch(async () => result);
  auto.prepare([a], { asrModel: "known-model" });

  assert.equal(auto.take(b, {}, { asrModel: "known-model" }), undefined);
  assert.equal(auto.take(target(a.key, "/qq/unbound.mp4"), {}, { asrModel: "known-model" }), undefined);
  assert.equal(auto.take(a, {}, { asrModel: "other-model" }), undefined);
  assert.equal(auto.take(a, {}, { asrModel: "known-model", mimoAsrKeyFile: "another-key-file" }), undefined);
  assert.equal(await auto.take(a, {}, { asrModel: "known-model" }), result);
});

test("the automatic queue rejects overflow and discards expired results", async () => {
  let now = 0, finish;
  const calls = [];
  const auto = createAutomaticWatch(source => {
    calls.push(source);
    if (calls.length === 1) return new Promise(done => { finish = done; });
    return { content: [] };
  }, { now: () => now });
  const videos = Array.from({ length: 7 }, (_, i) => target(String(i)));
  auto.prepare(videos);
  assert.equal(auto.take(videos[6]), undefined);
  await setImmediate();
  assert.equal(calls.length, 1);

  finish({ content: [] });
  await setImmediate();
  assert.equal(calls.length, 6);
  now += 2 * 60_000;
  assert.equal(auto.take(videos[5]), undefined);
  auto.prepare(videos);
  await setImmediate();
  assert.deepEqual(calls, videos.map(video => video.source));
});

test("rejected speculative work falls through and ordinary media failures retain the original result", async () => {
  const failure = { isError: true, details: { status: "unavailable" } };
  const results = [new Error("startup failed"), { details: { status: "busy" } }, failure];
  const auto = createAutomaticWatch(() => {
    const result = results.shift();
    if (result instanceof Error) throw result;
    return result;
  });
  const videos = [target("a"), target("b"), target("c")];
  auto.prepare(videos);
  const replies = await Promise.all(videos.map(video => auto.take(video)));
  assert.deepEqual(replies, [undefined, undefined, failure]);
});

test("an expired worker settles its waiter and the queue can process later messages", async () => {
  let now = 0;
  const first = target("first"), next = target("next");
  const checked = { content: ["next video"] };
  let aborted = false;
  const auto = createAutomaticWatch((source, _, __, signal) => {
    if (source.value !== first.source.value) return checked;
    return new Promise(done => signal.addEventListener("abort", () => { aborted = true; done(checked); }));
  }, { now: () => now });
  auto.prepare([first]);
  const waiter = auto.take(first);
  await setImmediate();
  now += 11 * 60_000;
  auto.prepare([next]);
  assert.equal(await waiter, undefined);
  assert.equal(aborted, true);
  assert.equal(await auto.take(next), checked);
});

test("the worker deadline fires during idle ingress and releases its waiter", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const video = target("stalled");
  let activeSignal;
  const auto = createAutomaticWatch((_source, _options, _config, signal) => {
    activeSignal = signal;
    return new Promise(done => signal.addEventListener("abort", () => done({ content: [] })));
  });
  auto.prepare([video]);
  const waiting = auto.take(video);
  await setImmediate();
  assert.equal(activeSignal.aborted, false);
  t.mock.timers.tick(11 * 60_000);
  assert.equal(await waiting, undefined);
  assert.equal(activeSignal.aborted, true);
});

test("one explicit reread can recover expired evidence without starting duplicate workers", async () => {
  let now = 0, calls = 0;
  const video = target("reread");
  const auto = createAutomaticWatch(async () => ({ number: ++calls }), { now: () => now });
  auto.prepare([video]);
  await setImmediate();
  now += 2 * 60_000;
  auto.prepare([video]);
  assert.equal(auto.status(video), undefined);
  auto.prepare([video, video], {}, { allowReread: true });
  assert.equal((await auto.take(video)).number, 2);
  auto.prepare([video], {}, { allowReread: true });
  assert.equal(auto.status(video), undefined);
  assert.equal(calls, 2);
});

test("an explicit cancellation aborts the worker and advances the queue", async () => {
  const first = target("cancelled"), next = target("next");
  let active;
  const auto = createAutomaticWatch((source, _, __, signal) => {
    if (source.value === next.source.value) return { ok: true };
    active = signal;
    return new Promise(done => signal.addEventListener("abort", () => done(undefined)));
  });
  const controller = new AbortController();
  auto.prepare([first, next]);
  const pending = auto.take(first, {}, {}, controller.signal, { cancelOnAbort: true });
  await setImmediate();
  controller.abort();
  assert.equal(await pending, undefined);
  assert.equal(active.aborted, true);
  assert.equal(auto.status(first), undefined);
  assert.deepEqual(await auto.take(next), { ok: true });
});
