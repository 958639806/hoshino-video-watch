import assert from "node:assert/strict";
import test from "node:test";
import { createBindings } from "../binding.js";

const link = "https://b23.tv/fixture";
const asset = "/fixture/inbound/video.mp4";

function fixture({ privateChat = false, media, content = link } = {}) {
  let clock = 1000000;
  const binding = createBindings({ now: () => clock });
  const senderId = "a".repeat(32), accountId = "default";
  const peer = privateChat ? "c2c:" + senderId : "group:fixture-group";
  const sessionKey = privateChat ? "agent:main:main" : "agent:main:qqbot:" + peer;
  const to = "qqbot:" + peer;
  const ctx = { sessionKey, sessionId: "session-1", runId: "run-1", channel: "qqbot",
    requester: { channel: "qqbot", trigger: "user", accountId, senderId, sourceMessageId: "msg-1",
      targetId: privateChat ? senderId : "fixture-group" },
    deliveryContext: {channel: "qqbot", accountId, to} };
  const call = { toolName: "hoshino_watch_video", toolCallId: "call-1", params: {frames: 6, start: 0} };
  function receive(messageId, text, fields = {}, identity = {}) {
    const origin = {channelId: "qqbot", sessionKey, accountId, senderId, messageId, conversationId: to, ...identity};
    return binding.receive({messageId, senderId: origin.senderId, from: to, content: text, timestamp: clock,
      metadata: {originatingChannel: "qqbot", originatingTo: to, qqCurrentUserText: text}, ...fields}, origin);
  }
  receive("msg-1", content, {media});
  return {binding, call, ctx, receive, advance: ms => { clock += ms; }};
}

for (const privateChat of [false, true]) {
  test(`the same pending ${privateChat ? "private" : "group"} invocation can be observed twice and taken once`, () => {
    const {binding, call, ctx} = fixture({privateChat});
    assert.equal(binding.bind({...call, toolName: "openclaw_direct__hoshino_watch_video"}, ctx), undefined);
    assert.equal(binding.bind(structuredClone(call), structuredClone(ctx)), undefined);
    const result = binding.take(call.toolCallId, call.params, ctx);
    assert.equal(result.target.source.value, link);
    assert.deepEqual(result.options, call.params);
    assert.throws(() => binding.take(call.toolCallId, call.params, ctx), /未能绑定/u);
  });
}

test("a valid but different principal, route, message, run or option cannot replace a pending binding", () => {
  const {binding, call, ctx, receive} = fixture();
  receive("msg-2", link);
  receive("msg-1", link, {}, {accountId: "other-account"});
  receive("msg-1", link, {}, {senderId: "b".repeat(32)});
  assert.equal(binding.bind(call, ctx), undefined);
  for (const patch of [{sessionId: "other-session"}, {runId: "other-run"},
    {requester: {...ctx.requester, sourceMessageId: "msg-2"}},
    {requester: {...ctx.requester, accountId: "other-account"}},
    {requester: {...ctx.requester, senderId: "b".repeat(32)}},
    {requester: {...ctx.requester, targetId: "other-group"}},
    {deliveryContext: {...ctx.deliveryContext, to: "qqbot:group:other-group"}}]) {
    assert.equal(binding.bind(call, {...ctx, ...patch}).block, true);
  }
  assert.equal(binding.bind({...call, params: {frames: 8, start: 0}}, ctx).block, true);
  assert.equal(binding.take(call.toolCallId, call.params, ctx).target.source.value, link);
});

test("a repeat rechecks attachment access and current selection", () => {
  const {binding, call, ctx} = fixture({content: ""});
  const current = {...ctx, requester: {...ctx.requester, readAssets: [asset]}};
  assert.equal(binding.bind(call, current), undefined);
  for (const assets of [[], ["/fixture/inbound/different.mp4"]]) {
    assert.equal(binding.bind(call, {...ctx, requester: {...ctx.requester, readAssets: assets}}).block, true);
  }
  assert.equal(binding.take(call.toolCallId, call.params, current).target.source.value, asset);
});

test("a verified private follow-up is reusable only within its source window", () => {
  const {binding, call, ctx, receive, advance} = fixture({privateChat: true});
  advance(1000);
  receive("ask", "帮我看看");
  const ask = {...ctx, requester: {...ctx.requester, sourceMessageId: "ask"}};
  assert.equal(binding.bind(call, ask), undefined);
  assert.equal(binding.bind(call, ask), undefined);
  advance(5 * 60000);
  assert.equal(binding.bind(call, ask).block, true);
  assert.throws(() => binding.take(call.toolCallId, call.params, ask), /未能绑定/u);
});

test("repeated observation neither refreshes expiry nor survives the after-tool cleanup", () => {
  const {binding, call, ctx, advance} = fixture();
  assert.equal(binding.bind(call, ctx), undefined);
  advance(30 * 60000 - 1);
  assert.equal(binding.bind(call, ctx), undefined);
  advance(1);
  assert.throws(() => binding.take(call.toolCallId, call.params, ctx));
  const next = fixture();
  assert.equal(next.binding.bind(next.call, next.ctx), undefined);
  assert.equal(next.binding.bind(next.call, next.ctx), undefined);
  next.binding.clear(next.call, next.ctx);
  assert.throws(() => next.binding.take(next.call.toolCallId, next.call.params, next.ctx));
});
