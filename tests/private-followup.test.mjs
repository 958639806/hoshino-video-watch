import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { createBindings } from "../binding.js";

const cardLink = "https://b23.tv/fixture";
const otherLink = "https://b23.tv/second";
const sender = "a".repeat(32);
const account = "default";
const privateMain = "agent:main:main";

function fixture() {
  let time = 1000000;
  const binding = createBindings({now: () => time});
  const route = (options = {}) => {
    const senderId = options.senderId ?? sender;
    const accountId = options.accountId ?? account;
    return { channelId: options.channelId ?? "qqbot", senderId, accountId,
      conversationId: options.conversationId ?? `qqbot:c2c:${senderId.toUpperCase()}`,
      sessionKey: options.sessionKey ?? `agent:main:qqbot:${accountId}:direct:${senderId}` };
  };
  function receive(messageId, input = {}) {
    const {content = "", link, files, unverified, timestamp, quote, ...scope} = input;
    const ctx = {...route(scope), messageId};
    const metadata = { originatingChannel: ctx.channelId, originatingTo: ctx.conversationId,
      ...(unverified ? {} : {qqCurrentUserText: content}),
      ...(link ? {qqMediaShareLinks: [{provider: "bilibili", url: link}]} : {}),
      ...(quote ? {replyToBody: quote} : {}) };
    return binding.receive({messageId, content, from: ctx.conversationId, senderId: ctx.senderId,
      timestamp: timestamp ?? time, metadata, ...(files ? {media: files} : {})}, ctx);
  }
  function requester(messageId, scope = {}, alias = false) {
    const {channelId, senderId, accountId, sessionKey, conversationId} = route(scope);
    return {channel: channelId, accountId, senderId, sessionKey: alias ? privateMain : sessionKey,
      runId: "run-" + messageId, requester: {channel: channelId, trigger: "user", accountId, senderId,
        sourceMessageId: messageId}, deliveryContext: {channel: channelId, accountId, to: conversationId}};
  }
  function call(messageId, options = {}, invocation = {}) {
    const context = requester(messageId, options, invocation.alias);
    const tool = {toolName: "hoshino_watch_video", toolCallId: "call-" + messageId, params: {}};
    return {context, tool, blocked: binding.bind(tool, context)?.block === true,
      take: overrides => binding.take(tool.toolCallId, {}, {...context, ...overrides})};
  }
  return {binding, receive, route, requester, call, clock: delta => {time += delta;}};
}

test("uses the immediate preceding card and retains its existing media work key", () => {
  const f = fixture();
  const [source] = f.receive("card", {link: cardLink});
  f.clock(1);
  assert.deepEqual(f.receive("ask", {content: "帮我看看刚才的视频。"}), []);
  const user = f.requester("ask", {}, true);
  assert.match(f.binding.hint({currentUserMessageId: "ask"}, user, {explicitOnly: true}).appendContext, /其刚在本 QQ 私聊分享/u);
  const invocation = f.call("ask", {}, {alias: true});
  assert.equal(invocation.blocked, false);
  assert.throws(() => invocation.take({requester: {...user.requester, sourceMessageId: "card"}}));
  assert.deepEqual(invocation.take(), {target: source, options: {}});
});

test("binds current prompt admission across a native direct/main alias without changing its run", () => {
  const f = fixture();
  f.receive("card", {content: cardLink});
  f.receive("ask", {content: "帮我看看"});
  const exact = f.requester("ask");
  const alias = {...f.requester("ask", {}, true), requester: {...exact.requester, sourceMessageId: undefined}};
  const digest = createHash("sha256").update(JSON.stringify(["qqbot", account, f.route().conversationId, "ask"])).digest("hex");
  const prompt = f.binding.hint({currentUserMessageId: "channel-user:v1:" + digest}, alias);
  assert.ok(prompt?.appendContext);
  const call = {toolName: "hoshino_watch_video", toolCallId: "native-alias", params: {}};
  const hook = {...exact, requester: alias.requester};
  assert.equal(f.binding.bind(call, hook), undefined);
  assert.throws(() => f.binding.take(call.toolCallId, {}, {...alias, runId: "wrong-run"}));
  assert.throws(() => f.binding.take(call.toolCallId, {}, {...alias, deliveryContext: {...alias.deliveryContext, to: "qqbot:c2c:other"}}));
  assert.equal(f.binding.take(call.toolCallId, {}, alias).target.source.value, cardLink);
});

test("keeps latest same-chat share and freezes the source on the current ask", () => {
  const f = fixture();
  f.receive("older", {content: otherLink});
  f.receive("card", {content: cardLink});
  f.receive("ask", {content: "帮我看看"});
  f.receive("newer", {link: otherLink});
  const call = f.call("ask");
  assert.equal(call.blocked, false);
  assert.equal(call.take().target.source.value, cardLink);
  assert.equal(f.call("unknown").blocked, true);
});

test("leaves normal current-message links and attachments in their original source path", () => {
  const f = fixture();
  f.receive("card", {link: cardLink});
  const [current] = f.receive("ask", {content: "帮我看看 " + otherLink});
  assert.equal(f.call("ask").take().target.key, current.key);
});

test("rejects expired, consumed, ambiguous, and noncanonical references", () => {
  for (const arrange of [
    f => {f.clock(300001); f.receive("ask", {content: "帮我看看"});},
    f => {f.receive("unrelated", {content: "说说天气"}); f.receive("ask", {content: "帮我看看"});},
    f => f.receive("ask", {content: "帮我看看", unverified: true}),
    f => f.receive("ask", {content: "帮我看看", quote: "别人的链接"}),
    f => f.receive("ask", {content: "帮我看看刚才的视频，再说说天气"}),
    f => f.receive("ask", {content: "帮我看看", files: [{kind: "image", path: "/staged/picture.png"}]}),
    f => {f.receive("ask", {content: "帮我看看", timestamp: 999999});},
    f => {f.receive("first-ask", {content: "帮我看看"}); f.receive("ask", {content: "帮我看看"});},
  ]) {
    const f = fixture();
    f.receive("card", {link: cardLink});
    arrange(f);
    assert.equal(f.call("ask").blocked, true, arrange.toString());
  }
  const f = fixture();
  f.receive("card", {link: cardLink, content: otherLink});
  f.receive("ask", {content: "帮我看看"});
  assert.equal(f.call("ask").blocked, true);
});

test("never uses another actor, account, private peer, group, or web chat source", () => {
  for (const scope of [{senderId: "b".repeat(32)}, {accountId: "second"},
    {conversationId: "qqbot:c2c:wrong-target", sessionKey: privateMain},
    {conversationId: "qqbot:group:group123", sessionKey: "agent:main:qqbot:group:group123"},
    {channelId: "webchat", conversationId: "webchat:main", sessionKey: privateMain}]) {
    const f = fixture();
    f.receive("card", {link: cardLink});
    f.receive("ask", {content: "帮我看看", ...scope});
    assert.equal(f.call("ask", scope).blocked, true, JSON.stringify(scope));
  }
});

test("out-of-order observation invalidates the selected scope without changing authoritative IDs", () => {
  const f = fixture();
  f.receive("card", {link: cardLink});
  f.clock(5);
  f.receive("ask", {content: "帮我看看"});
  assert.equal(f.call("ask").blocked, false);
  f.receive("delayed", {content: "迟到的消息", timestamp: 1000002});
  assert.equal(f.call("ask").blocked, true);
});
