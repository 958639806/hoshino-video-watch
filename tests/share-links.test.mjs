import assert from "node:assert/strict";
import test from "node:test";
import { createBindings } from "../binding.js";

const short = "https://b23.tv/fixture";
const long = "https://www.bilibili.com/video/BV1TestABC23?p=2";
const audio = "https://music.163.com/song?id=42";
const senderId = "a".repeat(32);
const accountId = "default";
const group = "member-group";
const sessionKey = `agent:main:qqbot:group:${group}`;
const conversationId = `group:${group}`;
const messageId = "fixture-card-message";
const groupContext = { sessionKey, conversationId, accountId, channelId: "qqbot", senderId, messageId };

function incoming(context, content = "") {
  const { sessionKey, senderId, accountId, conversationId, messageId } = context;
  return { channel: "qqbot", sessionKey, senderId, accountId, conversationId, messageId, content };
}

function observe(context, share, overrides = {}) {
  const conversation = `qqbot:${context.conversationId}`;
  return { ...incoming({ ...context, conversationId: conversation }), ...overrides,
    metadata: { originatingChannel: "qqbot", originatingTo: conversation, qqMediaShareLinks: [share] } };
}

function target(value) {
  return [{ kind: "url", value }];
}

test("the claiming hook reuses the observation of a B23 card for exactly the current group source", () => {
  const binding = createBindings();
  const event = incoming(groupContext);
  assert.deepEqual(binding.dispatchTargets(event, groupContext), []);
  const observed = observe(groupContext, { provider: "bilibili", url: short });
  assert.deepEqual(binding.receive(observed, { ...groupContext, conversationId: observed.conversationId })
    .map(row => row.source), target(short));
  assert.deepEqual(binding.dispatchTargets(event, groupContext).map(row => row.source), target(short));
  for (const changes of [
    { senderId: "another-sender" }, { accountId: "another-account" }, { messageId: "another-source" },
    { sessionKey: sessionKey + "-other", conversationId: conversationId + "-other" },
    { channelId: "webchat" },
  ]) {
    const wrong = { ...groupContext, ...changes };
    assert.deepEqual(binding.dispatchTargets(incoming(wrong), wrong), []);
  }
});

test("an exact private card can bind the explicit tool across the native direct/main session aliases", () => {
  const route = { ...groupContext, sessionKey: `agent:main:qqbot:${accountId}:direct:${senderId}`,
    conversationId: `c2c:${senderId}`, runId: "private-run" };
  const binding = createBindings();
  const observed = observe(route, { provider: "bilibili", url: long });
  binding.receive(observed, { ...route, conversationId: observed.conversationId });
  const call = { toolName: "hoshino_watch_video", toolCallId: "fixture-call", params: {} };
  const requester = { channel: "qqbot", trigger: "user", senderId, accountId, sourceMessageId: messageId };
  const explicit = { ...route, sessionKey: "agent:main:main", requester };
  assert.match(binding.hint({ currentUserMessageId: messageId }, explicit, { explicitOnly: true }).appendContext,
    /仅在用户明确要求查看视频/);
  assert.equal(binding.bind(call, explicit), undefined);
  assert.deepEqual(binding.take(call.toolCallId, call.params, explicit).target.source, target(long)[0]);
  assert.equal(binding.bind(call, { ...explicit, requester: { ...requester, sourceMessageId: "later-source" } }).block, true);
});

test("a rendered card preview is deduplicated without dropping other current links or video parts", () => {
  const binding = createBindings();
  const trackedUrl = "https://m.bilibili.com/video/BV1TestABC23/?p=2&share_source=fixture";
  const otherPart = "https://www.bilibili.com/video/BV1TestABC23?p=3";
  const otherPlatform = "https://v.douyin.com/fixture/";
  const content = [trackedUrl, otherPlatform, otherPart].join(" ");
  const preview = incoming(groupContext, content);
  assert.deepEqual(binding.dispatchTargets(preview, groupContext).map(row => row.source),
    [trackedUrl, otherPlatform, otherPart].flatMap(target));
  const observed = observe(groupContext, { provider: "bilibili", url: long }, { content });
  binding.receive(observed, { ...groupContext, conversationId: observed.conversationId });
  assert.deepEqual(binding.dispatchTargets(preview, groupContext).map(row => row.source),
    [long, otherPlatform, otherPart].flatMap(target));
  const requester = {channel: "qqbot", trigger: "user", senderId, accountId, sourceMessageId: messageId};
  const ctx = {...groupContext, requester, runId: "group-preview-run"};
  const call = {toolName: "hoshino_watch_video", toolCallId: "group-preview-call",
    params: {url: trackedUrl, sourceIndex: 1}};
  assert.equal(binding.bind(call, ctx), undefined);
  assert.deepEqual(binding.take(call.toolCallId, call.params, ctx).target.source, target(long)[0]);
  assert.equal(binding.bind({...call, params: {url: trackedUrl, sourceIndex: 2}}, ctx).block, true);
});

test("only the observed Bilibili preview selects its private card, and the canonical target is used", () => {
  const binding = createBindings();
  const tracked = "https://m.bilibili.com/video/BV1TestABC23/?p=2&share_source=fixture";
  const route = {...groupContext, sessionKey: `agent:main:qqbot:direct:${senderId}`,
    conversationId: `c2c:${senderId}`, runId: "private-preview-run"};
  const requester = {channel: "qqbot", trigger: "user", senderId, accountId, sourceMessageId: messageId};
  const call = {toolName: "hoshino_watch_video", toolCallId: "private-preview-call", params: {url: tracked}};
  const ctx = {...route, requester};
  const card = {provider: "bilibili", url: long};
  const first = observe(route, card, {content: tracked});
  binding.receive(first, {...route, conversationId: first.conversationId});
  assert.equal(binding.bind(call, ctx), undefined);
  assert.deepEqual(binding.take(call.toolCallId, call.params, ctx).target.source, target(long)[0]);
  for (const url of [tracked.replace("fixture", "unseen"), tracked.replace("p=2", "p=3"),
    tracked.replace("BV1TestABC23", "BV1abCDef234")]) {
    assert.equal(binding.bind({...call, params: {url}}, ctx).block, true);
  }
  const next = {...route, runId: "private-next-run", messageId: "next-card"};
  const second = observe(next, card);
  binding.receive(second, {...next, conversationId: second.conversationId});
  assert.equal(binding.bind(call, {...next, requester: {...requester, sourceMessageId: next.messageId}}).block, true);
});

test("card observation preserves already admitted video attachments in this same message", () => {
  const binding = createBindings();
  const file = "/fixture/inbound/clip.mp4";
  binding.receive({ ...incoming(groupContext), media: [{ path: file, contentType: "video/mp4" }] }, groupContext);
  const observed = observe(groupContext, { provider: "bilibili", url: short });
  binding.receive(observed, { ...groupContext, conversationId: observed.conversationId });
  assert.deepEqual(binding.dispatchTargets(incoming(groupContext), groupContext).map(row => row.source),
    [{ kind: "file", value: file }, ...target(short)]);
});

test("video ignores NetEase cards, unsupported provider URLs and links in quoted or rendered history fields", () => {
  const binding = createBindings();
  for (const share of [
    { provider: "netease", url: audio },
    { provider: "bilibili", url: "https://www.youtube.com/watch?v=fixture1234" },
    { provider: "bilibili", url: "https://www.bilibili.com.invalid/video/BV1TestABC23" },
  ]) {
    const event = observe(groupContext, share, { body: short, bodyForAgent: long, replyToBody: long,
      raw: { ark_data: { url: long } }, msg_elements: [{ content: long }] });
    assert.deepEqual(binding.receive(event, { ...groupContext, conversationId: event.conversationId }), []);
    assert.deepEqual(binding.dispatchTargets(event, { ...groupContext, conversationId: event.conversationId }), []);
  }
});
