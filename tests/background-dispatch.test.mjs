import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { createVideoDispatch } from "../background-dispatch.js";

const sessionKey = "agent:main:qqbot:group:sample-group";
const ctx = { sessionKey, channelId: "qqbot", conversationId: "group:Sample-Group", accountId: "account", senderId: "sender", messageId: "msg-01" };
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
  await nextTick();
  assert.equal(calls, 1);
  assert.equal(d.isPending(targets[0]), false);
  unblock({ runId: "worker-run" });
  assert.deepEqual(await Promise.all([first, retry]), [{ handled: true }, { handled: true }]);
  assert.equal(d.isPending(targets[0]), true);
  assert.equal(d.isPending({ ...targets[0], key: "unrelated" }), false);
  d.finish({}, { sessionKey: session, runId: "worker-run" });
  assert.equal(d.isPending(targets[0]), false);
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

function passiveRuntime({ wait, send, now = () => 225_000 }) {
  let completion;
  const runs = [];
  const warnings = [];
  const d = createVideoDispatch({ now, detach: work => (completion = Promise.resolve().then(work)) });
  const api = { logger: { warn: message => warnings.push(message) }, runtime: {
    channel: { outbound: { loadAdapter: async channel => {
      assert.equal(channel, "qqbot");
      return { bindPassiveText: origin => result => send({ ...origin, ...result }) };
    } } },
    subagent: { run: async request => {
      assert.equal("completionDelivery" in request, false);
      assert.equal(request.deliver, false);
      assert.equal(request.lane, "subagent");
      runs.push(request);
      return { sessionKey: request.sessionKey, runId: request.sessionKey };
    }, waitForRun: wait },
  } };
  return { api, d, runs, warnings, completed: () => completion };
}

test("video analysis and its outbound send never hold the dispatch hook", async () => {
  const jobs = new Map();
  const analysisStarted = Promise.withResolvers();
  const sendStarted = Promise.withResolvers();
  const qqResponse = Promise.withResolvers();
  const { api, d, runs, completed } = passiveRuntime({
    wait: ({ runId, timeoutMs }) => {
      assert.equal(timeoutMs, 217_000);
      const job = Promise.withResolvers();
      jobs.set(runId, job);
      analysisStarted.resolve();
      return job.promise;
    },
    send: input => {
      sendStarted.resolve(input);
      return qqResponse.promise;
    },
  });
  const sharing = { ...event, timestamp: 222_000, replyToId: "quoted-older-message" };
  assert.deepEqual(await d.dispatch(api, sharing, { ...ctx, replyToId: sharing.replyToId }, targets), { handled: true });
  assert.equal(runs.length, 0);
  const chat = { ...event, content: "普通聊天", messageId: "ordinary-01" };
  const chatCtx = { ...ctx, messageId: chat.messageId };
  assert.equal(await d.dispatch(api, chat, chatCtx, []), undefined);
  assert.deepEqual(await d.dispatch(api, sharing, ctx, targets), { handled: true });
  await analysisStarted.promise;
  const [{ sessionKey: key, idempotencyKey }] = runs;
  assert.ok(jobs.has(key));
  assert.equal(runs.length, 1);

  const worker = d.worker(key);
  d.noteEvidence(key, worker, { status: "frames_returned" });
  d.finish({}, { sessionKey: key, runId: key });
  assert.equal(d.worker(key), worker);
  jobs.get(key).resolve({ runId: key, status: "ok", terminalReply: { disposition: "visible", text: "00:03 画面出现兑换按钮。" } });
  assert.deepEqual(await sendStarted.promise, {
    to: "qqbot:group:Sample-Group", accountId: "account", replyToId: "msg-01",
    receivedAt: 222_000, operationId: idempotencyKey, text: "00:03 画面出现兑换按钮。",
  });
  assert.equal(await d.dispatch(api, chat, chatCtx, []), undefined);
  qqResponse.resolve({ sendState: "confirmed", messageId: "qq-ack" });
  await completed();
  assert.equal(d.worker(key), undefined);
  assert.deepEqual(await d.dispatch(api, sharing, ctx, targets), { handled: true });
  assert.equal(runs.length, 1);
});

test("exact passive delivery does not substitute a different conversation or expired request", async () => {
  const { api, d, runs } = passiveRuntime({
    wait: () => assert.fail("must not wait"),
    send: () => assert.fail("must not send"),
  });
  for (const conversationId of [undefined, "group:another-group", "qqbot:group:another-group", "Group:Sample-Group"]) {
    assert.equal(await d.dispatch(api, event, { ...ctx, conversationId }, targets), undefined);
  }
  assert.equal(await d.dispatch(api, { ...event, timestamp: 1 }, ctx, targets), undefined);
  assert.equal(runs.length, 0);
});

test("a slow admission on the passive adapter releases the hook and reports failure to the original group once", async () => {
  const admission = Promise.withResolvers();
  const started = Promise.withResolvers();
  const sent = [];
  const { api, d, completed } = passiveRuntime({
    wait: () => assert.fail("rejected admission must not be observed"),
    send: input => { sent.push(input); return { sendState: "confirmed", messageId: "ack" }; },
  });
  api.runtime.subagent.run = request => {
    assert.equal(request.completionDelivery, undefined);
    started.resolve();
    return admission.promise;
  };
  const original = { ...ctx, conversationId: "qqbot:group:Sample-Group" };
  assert.deepEqual(await d.dispatch(api, event, original, targets), { handled: true });
  await started.promise;
  assert.equal(await d.dispatch(api, { ...event, messageId: "next" }, { ...original, messageId: "next" }, []), undefined);
  admission.reject(new Error("admission unavailable"));
  await completed();
  assert.deepEqual(await d.dispatch(api, event, original, targets), { handled: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "qqbot:group:Sample-Group");
  assert.equal(sent[0].replyToId, ctx.messageId);
  assert.match(sent[0].text, /没能开始/u);
});

test("a missing, rejected, or uncertain acknowledgement never triggers another send", async () => {
  for (const receipt of [undefined, { sendState: "not-sent" }, { sendState: "uncertain" }, { sendState: "confirmed" }]) {
    let calls = 0;
    const { api, d, runs, warnings, completed } = passiveRuntime({
      wait: async ({ runId }) => ({
        runId, status: "ok", terminalReply: { disposition: "visible", text: "看到了标题，场景应当是……" },
      }),
      send: async ({ text }) => {
        calls++;
        assert.match(text, /未能读取视频画面/u);
        assert.doesNotMatch(text, /应当/u);
        return receipt;
      },
    });
    await d.dispatch(api, event, ctx, targets);
    await completed();
    d.finish({}, { sessionKey: runs[0].sessionKey, runId: runs[0].sessionKey });
    assert.deepEqual(await d.dispatch(api, event, ctx, targets), { handled: true });
    assert.equal(calls, 1);
    assert.equal(warnings.length, 1);
  }
});

test("ignores foreign and silent terminal outputs", async () => {
  for (const result of [
    { runId: "foreign-run", status: "ok", terminalReply: { disposition: "visible", text: "another run" } },
    { status: "ok", terminalReply: { disposition: "silent" } },
  ]) {
    const { api, d, completed } = passiveRuntime({
      wait: async ({ runId }) => ({ runId, ...result }),
      send: () => assert.fail("must not send"),
    });
    await d.dispatch(api, event, ctx, targets);
    await completed();
  }
});

test("reports analysis timeout once, with time remaining to receive a QQ acknowledgement", async () => {
  let at = 100_000;
  const sent = [];
  const { api, d, completed } = passiveRuntime({
    now: () => at,
    wait: async ({ runId, timeoutMs }) => {
      assert.equal(timeoutMs, 220_000);
      at += timeoutMs;
      return { runId, status: "timeout" };
    },
    send: async input => {
      sent.push(input);
      return { sendState: "confirmed", messageId: "qq-ack" };
    },
  });
  await d.dispatch(api, event, ctx, targets);
  await completed();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /等得太久/u);
  assert.equal(at - sent[0].receivedAt, 220_000);
});
