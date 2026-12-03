import assert from "node:assert/strict";
import test from "node:test";
import { createVideoDispatch } from "../background-dispatch.js";

const sessionKey = "agent:main:qqbot:group:sample-group";
const ctx = { sessionKey, channelId: "qqbot", accountId: "account", senderId: "sender", messageId: "msg-01" };
const event = { sessionKey, channel: "qqbot", isGroup: true, senderId: "sender", messageId: "msg-01", content: "" };
const targets = [{ key: "trusted-origin", source: { kind: "file", value: "/var/qq/original.mp4" } }];
const evidence = { toolName: "openclaw__hoshino_video_evidence" };

test("a no-text video is delegated using current-requester delivery and only waits for admission", async () => {
  const d = createVideoDispatch();
  const api = { runtime: { subagent: { run: async request => {
    assert.equal(d.worker(request.sessionKey).targets, targets);
    assert.match(request.sessionKey, /^agent:main:subagent:hoshino-watch-[0-9a-f-]{36}$/);
    assert.match(request.idempotencyKey, /^hoshino-watch-[0-9a-f]{64}$/);
    assert.equal(request.completionDelivery, "current-requester");
    assert.equal(request.promptMode, "minimal");
    assert.equal(request.lightContext, true);
    assert.equal(request.lane, "subagent");
    assert.deepEqual(request.toolsAlsoAllow, ["hoshino_video_evidence"]);
    assert.match(request.message, /JSON.+：""/u);
    assert.doesNotMatch(request.message, /original\.mp4|sample-group/);
    return { runId: "worker-run", sessionKey: request.sessionKey };
  } } } };
  assert.deepEqual(await d.dispatch(api, event, ctx, targets), { handled: true });
});

test("concurrent duplicate deliveries share one admission and completed deliveries stay deduplicated", async () => {
  const d = createVideoDispatch();
  let unblock, session, calls = 0;
  const api = { runtime: { subagent: { run: request => {
    session = request.sessionKey;
    calls++;
    return new Promise(resolve => { unblock = resolve; });
  } } } };
  const first = d.dispatch(api, event, ctx, targets);
  const retry = d.dispatch(api, event, ctx, targets);
  await Promise.resolve();
  assert.equal(calls, 1);
  unblock({ runId: "worker-run" });
  assert.deepEqual(await Promise.all([first, retry]), [{ handled: true }, { handled: true }]);
  d.finish({}, { sessionKey: session, runId: "worker-run" });
  assert.equal(d.worker(session), undefined);
  assert.deepEqual(await d.dispatch(api, event, ctx, targets), { handled: true });
  assert.equal(calls, 1);
});

test("only exact bound QQ group origins may dispatch and failed admissions can retry", async () => {
  const d = createVideoDispatch();
  let requested, calls = 0;
  const api = { runtime: { subagent: { run: async request => {
    requested = request.sessionKey;
    if (++calls === 1) throw new Error("not admitted");
    return { runId: "worker-run" };
  } } } };
  assert.equal(await d.dispatch(api, { ...event, senderId: "another" }, ctx, targets), undefined);
  assert.equal(await d.dispatch(api, { ...event, accountId: "different" }, ctx, targets), undefined);
  assert.equal(await d.dispatch(api, { ...event, messageId: "other" }, ctx, targets), undefined);
  assert.equal(await d.dispatch(api, { ...event, sessionKey: sessionKey + "-other" }, ctx, targets), undefined);
  for (const nonGroupKey of ["agent:main:qqbot:direct:peer", "agent:main:qqbot:channel:room"]) {
    assert.equal(await d.dispatch(api, { ...event, sessionKey: nonGroupKey }, { ...ctx, sessionKey: nonGroupKey }, targets), undefined);
  }
  assert.equal(await d.dispatch(api, event, { ...ctx, channelId: "other" }, targets), undefined);
  assert.equal(await d.dispatch(api, event, ctx, []), undefined);
  assert.equal(await d.dispatch(api, event, { ...ctx, trigger: "heartbeat" }, targets), undefined);
  assert.equal(calls, 0);
  assert.equal(await d.dispatch(api, event, ctx, targets), undefined);
  assert.equal(d.worker(requested), undefined);
  assert.deepEqual(await d.dispatch(api, event, ctx, targets), { handled: true });
});

test("an unlabeled QQ group still dispatches a shared link in the background", async () => {
  const d = createVideoDispatch();
  const content = "复制打开抖音 https://v.douyin.com/Abc123Xyz12/";
  const links = [{ key: "trusted-share", source: { kind: "url", value: "https://v.douyin.com/Abc123Xyz12/" } }];
  const api = { runtime: { subagent: { run: async request => {
    assert.deepEqual(d.worker(request.sessionKey).targets, links);
    return { runId: "worker-run" };
  } } } };
  assert.deepEqual(await d.dispatch(api, { ...event, isGroup: false, content }, ctx, links), { handled: true });
});

test("only the verified worker run can read evidence and all unrelated worker tools are blocked", async () => {
  let at = 0, admittedSession;
  const d = createVideoDispatch({ now: () => at });
  const api = { runtime: { subagent: { run: async request => {
    admittedSession = request.sessionKey;
    return { runId: "worker-run", sessionKey: admittedSession };
  } } } };
  await d.dispatch(api, event, ctx, targets);
  const worker = { sessionKey: admittedSession, runId: "worker-run" };
  assert.equal(d.guard(evidence, worker), undefined);
  const nativeEvidence = { toolName: "openclawhoshino_video_evidence" };
  assert.equal(d.guard(nativeEvidence, worker), undefined);
  assert.equal(d.guard(nativeEvidence, ctx).block, true);
  assert.equal(d.guard(evidence, { ...worker, runId: "other" }).block, true);
  assert.equal(d.guard(evidence, ctx).block, true);
  assert.equal(d.guard({ toolName: "message" }, worker).block, true);
  assert.equal(d.guard(evidence, { ...worker, sessionKey: admittedSession + "unknown" }).block, true);
  assert.equal(d.guard({ toolName: "stay_silent" }, ctx), undefined);
  d.finish({}, { ...worker, runId: "other" });
  assert.ok(d.worker(admittedSession));
  at = 16 * 60_000;
  assert.equal(d.worker(admittedSession), undefined);
  assert.equal(d.guard(evidence, worker).block, true);
});
