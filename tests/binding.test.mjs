import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createBindings } from "../binding.js";

const path = "/qq/media/clip.mp4";
const otherPath = "/qq/media/second.mp4";
const link = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const session = "agent:main:qqbot:group:one";
const ctx = {
  sessionKey: session, channelId: "qqbot", accountId: "account", senderId: "sender", runId: "run",
  requester: { channel: "qqbot", trigger: "user", accountId: "account", senderId: "sender", sourceMessageId: "msg" },
};
const tool = { toolName: "hoshino_watch_video", toolCallId: "tool", params: {} };
function receive(bindings, content = "", media, context = ctx) {
  bindings.receive({ senderId: context.senderId, messageId: context.requester.sourceMessageId, content, media }, context);
}
function blocked(result) { assert.equal(result?.block, true); }

test("the current binary attachment is available without a video MIME type, and the call can be consumed once", () => {
  const b = createBindings();
  receive(b, "", [{ path, contentType: "application/octet-stream" }]);
  const current = { ...ctx, requester: { ...ctx.requester, readAssets: [path] } };
  assert.equal(b.bind(tool, current), undefined);
  const watched = b.take("tool", {}, current);
  assert.deepEqual(watched.target.source, { kind: "file", value: path });
  assert.deepEqual(watched.options, {});
  assert.throws(() => b.take("tool", {}, current));
});

test("the original platform URL comes only from the bound QQ receipt", () => {
  const b = createBindings();
  receive(b, `群友分享：${link}，请看视频`, []);
  assert.equal(b.bind(tool, ctx), undefined);
  assert.deepEqual(b.take("tool", {}, ctx).target.source, { kind: "url", value: link });
  for (const wrong of [
    { ...ctx, sessionKey: "agent:main:qqbot:group:two" },
    { ...ctx, accountId: "other", requester: { ...ctx.requester, accountId: "other" } },
    { ...ctx, senderId: "other", requester: { ...ctx.requester, senderId: "other" } },
    { ...ctx, requester: { ...ctx.requester, sourceMessageId: "later" } },
    { ...ctx, requester: { ...ctx.requester, trigger: "cron" } },
  ]) blocked(b.bind({ ...tool, currentUserMessage: link }, wrong));
});

test("12.3 requester binds the exact inbound run without a sourceMessageId", () => {
  const b = createBindings();
  const requester = { channel: "qqbot", accountId: "account", senderId: "sender" };
  const current = { ...ctx, requester };
  b.receive({ content: link, sessionKey: session }, { ...current, messageId: "message-a" });
  assert.equal(b.bind(tool, current), undefined);
  assert.equal(b.take("tool", {}, current).target.source.value, link);
  for (const altered of [
    { runId: "next" }, { trigger: "memory" }, { sessionKey: session + "-other" },
    { senderId: "other", requester: { ...requester, senderId: "other" } },
  ]) blocked(b.bind(tool, { ...current, ...altered }));
  b.receive({ content: "ordinary text" }, { ...current, messageId: "message-b" });
  blocked(b.bind(tool, current));
});

test("a QQ Douyin share binds when the agent tool hook exposes a conversation ID as channelId", () => {
  const b = createBindings();
  const douyin = "https://v.douyin.com/Abc123Xyz12/";
  receive(b, `打开抖音看看 ${douyin} ，复制这条消息`, []);
  const native = {
    sessionKey: session, channelId: "one", runId: "run", requester: ctx.requester,
  };
  assert.equal(b.bind(tool, native), undefined);
  assert.deepEqual(b.take("tool", {}, native).target.source, { kind: "url", value: douyin });
  assert.match(b.bind(tool, { ...native, messageProvider: "other" }).blockReason, /未能绑定/u);
  assert.match(b.bind(tool, { ...native, requester: { ...native.requester, sourceMessageId: "later" } }).blockReason,
    /没有可读取/u);
});

test("paths typed by a user, image paths, unsupplied media parameters and unsupported hosts do not bind", () => {
  const b = createBindings();
  receive(b, `[Attachment: ${path}] file:///qq/media/x.mp4 https://www.youtube.com.invalid/watch?v=dQw4w9WgXcQ`, [
    { path: "/qq/media/thumb.png", contentType: "image/png" },
  ]);
  blocked(b.bind(tool, ctx));
  assert.equal(b.hint({ currentUserMessage: link, currentUserMessageId: "msg" }, ctx), undefined);
  for (const params of [{ path }, { url: link }, { source: { kind: "file", value: path } }]) {
    blocked(b.bind({ ...tool, params }, ctx));
  }
});

test("multiple inputs are ordered, duplicate URLs collapse, and invalid choices return a bounded message", () => {
  const b = createBindings();
  receive(b, `${link} ${link}`, [{ path }, { path: otherPath }]);
  assert.match(b.hint({ currentUserMessageId: "msg" }, ctx).appendContext, /1（附件）、2（附件）、3（www.youtube.com）/u);
  blocked(b.bind(tool, ctx));
  for (const index of [-1, 0, "2", 1.5, 4]) blocked(b.bind({ ...tool, params: { sourceIndex: index } }, ctx));
  const params = { sourceIndex: 2, start: 3, end: 9.5, frames: 6 };
  assert.equal(b.bind({ ...tool, params }, ctx), undefined);
  const watched = b.take("tool", params, ctx);
  assert.deepEqual(watched.target.source, { kind: "file", value: otherPath });
  assert.deepEqual(watched.options, { start: 3, end: 9.5, frames: 6 });
  assert.equal(b.hint({ currentUserMessageId: "different" }, ctx), undefined);
});

test("trusted requester assets can supply a missing media field and limit a delivered receipt", () => {
  const b = createBindings();
  const current = { ...ctx, requester: { ...ctx.requester, readAssets: [path] } };
  assert.equal(b.bind(tool, current), undefined);
  assert.equal(b.take("tool", {}, current).target.source.value, path);
  receive(b, "", [{ path: otherPath }]);
  blocked(b.bind(tool, current));
  assert.equal(b.hint({ currentUserMessageId: "msg" }, current), undefined);
  const withLink = createBindings();
  receive(withLink, link, [], ctx);
  assert.match(withLink.hint({ currentUserMessageId: "msg" }, ctx).appendContext, /1（www.youtube.com）/u);
  const params = { sourceIndex: 2 };
  assert.equal(withLink.bind({ ...tool, params }, current), undefined);
  assert.equal(withLink.take("tool", params, current).target.source.value, path);
});

test("a restricted attachment cannot shift the receipt's source indices or substitute another file", () => {
  const b = createBindings();
  receive(b, link, [{ path }, { path: otherPath }]);
  const current = { ...ctx, requester: { ...ctx.requester, readAssets: [otherPath] } };
  blocked(b.bind({ ...tool, params: { sourceIndex: 1 } }, current));
  assert.match(b.hint({ currentUserMessageId: "msg" }, current).appendContext, /2（附件）、3（www.youtube.com）/u);
  const params = { sourceIndex: 2 };
  assert.equal(b.bind({ ...tool, params }, current), undefined);
  assert.equal(b.take("tool", params, ctx).target.source.value, otherPath);
});

test("mismatched hook identity, run IDs, execution args, and expired receipts fail closed", () => {
  let time = 0;
  const b = createBindings({ now: () => time });
  receive(b, link, []);
  blocked(b.bind({ ...tool, runId: "other-run" }, ctx));
  blocked(b.bind(tool, { ...ctx, channel: "other" }));
  for (const params of [{ start: NaN }, { end: 0 }, { start: 4, end: 3 }, { frames: 1 }, { frames: 33 }]) {
    blocked(b.bind({ ...tool, params }, ctx));
  }
  assert.equal(b.bind(tool, ctx), undefined);
  assert.throws(() => b.take("tool", {}, { ...ctx, sessionKey: "other" }));
  assert.throws(() => b.take("tool", {}, { ...ctx, runId: "other" }));
  assert.throws(() => b.take("tool", {}, { ...ctx, requesterSenderId: "other" }));
  assert.throws(() => b.take("tool", { frames: 8 }, ctx));
  assert.equal(b.bind(tool, ctx), undefined);
  time = 30 * 60_000;
  assert.throws(() => b.take("tool", {}, ctx));
  blocked(b.bind(tool, ctx));
});

test("optional source aliases are checked against the original account, session and sender", () => {
  const verified = { rawSourceId: "msg", sessionKey: session, accountId: "account" };
  const b = createBindings({ resolveOrigin: () => verified });
  receive(b, link, []);
  const alias = { ...ctx, requester: { ...ctx.requester, sourceMessageId: "alias" } };
  assert.equal(b.bind(tool, alias), undefined);
  assert.equal(b.take("tool", {}, alias).target.source.value, link);
  blocked(b.bind(tool, { ...alias, senderId: "other", requester: { ...alias.requester, senderId: "other" } }));
  verified.sessionKey = "other";
  blocked(b.bind(tool, alias));
});

test("a host prompt hook can identify this native incoming video by its run id", () => {
  const b = createBindings();
  receive(b, link, []);
  const host = { sessionKey: session, channelId: "one", messageProvider: "qqbot",
    accountId: "account", senderId: "sender", runId: "msg", trigger: "user" };
  assert.match(b.hint({ currentUserMessageId: "durable-admission-id" }, host).appendContext, /单发视频/u);
  assert.equal(b.hint({}, { ...host, runId: "next-ordinary-message" }), undefined);
  assert.equal(b.hint({}, { ...host, senderId: "other" }), undefined);
});

test("a pending or foreign attachment cannot automatically start a video task", () => {
  const b = createBindings();
  const inbound = { ...ctx, messageId: "msg" };
  const event = { senderId: "sender", messageId: "msg", sessionKey: session, content: "" };
  const media = [{ path, contentType: "application/octet-stream", messageId: "msg" }];
  assert.deepEqual(b.receive({ ...event, media, mediaStagingPending: true }, inbound), []);
  assert.deepEqual(b.receive({ ...event, media: [{ ...media[0], messageId: "another" }] }, inbound), []);
  assert.equal(b.receive({ ...event, media }, inbound).length, 1);
  assert.equal(b.dispatchTargets(event, inbound).length, 1);
  assert.deepEqual(b.dispatchTargets(event, { ...inbound, messageId: "another" }), []);
});

test("OpenClaw registration passes the verified source and preserves native image and text tool results", async () => {
  const asModule = source => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
  const entryUrl = new URL("../index.js", import.meta.url).href;
  const mock = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "openclaw/plugin-sdk/plugin-entry") return asModule(
      "export const definePluginEntry = d => d, buildJsonPluginConfigSchema = jsonSchema => ({jsonSchema});"
    );
    if (specifier === "openclaw/plugin-sdk/runtime-store") return asModule(
      "export function createPluginRuntimeStore() {let v; return {tryGetRuntime:()=>v,setRuntime:n=>{v=n}};}"
    );
    if (specifier === "openclaw/plugin-sdk/webhook-request-guards") return asModule(
      "export const runDetachedWebhookWork = work => Promise.resolve().then(work);",
    );
    if (specifier === "./watch.js" && context.parentURL === entryUrl) {
      return asModule(`export async function watchVideo(source, options, config, signal) {
        signal.throwIfAborted();
        globalThis.__testWatchCalls = (globalThis.__testWatchCalls ?? 0) + 1;
        return {content: [{type:"text",text:"抽帧 0:01"}, {type:"image",data:"cGl4ZWw=",mimeType:"image/jpeg"}],
          details:{source,options,config}};
      }`);
    }
    return next(specifier, context);
  } });
  try {
    const hooks = {};
    const tools = new Map();
    const api = { on: (kind, hook) => { hooks[kind] = hook; }, registerTool: (factory, opts) => tools.set(opts.name, factory),
      pluginConfig: { pythonPath: "python" } };
    const { default: plugin } = await import("../index.js");
    plugin.register(api);
    const runner = tools.get("hoshino_watch_video")(ctx);
    hooks.message_received({ senderId: "sender", messageId: "msg", content: link }, ctx);
    assert.match(hooks.before_prompt_build({ currentUserMessageId: "msg" }, ctx).appendContext, /hoshino_watch_video/u);
    const args = {};
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hooks.before_tool_call({ ...tool, params: args }, ctx), undefined);
    const signal = new AbortController().signal;
    const result = await runner.execute(tool.toolCallId, args, signal);
    assert.deepEqual(result.content.map(part => part.type), ["text", "image"]);
    assert.deepEqual(result.details, { source: { kind: "url", value: link }, options: args, config: api.pluginConfig });
    await assert.rejects(() => runner.execute(tool.toolCallId, args, signal));
    const revisit = { start: 1, end: 2 };
    assert.equal(hooks.before_tool_call({ ...tool, toolCallId: "revisit", params: revisit }, ctx), undefined);
    const reviewed = await runner.execute("revisit", revisit, signal);
    assert.deepEqual(reviewed.details.options, revisit);
    assert.deepEqual(reviewed.content.map(part => part.type), ["text", "image"]);
    assert.equal(runner.parameters.properties.url.maxLength, 4096);

    const dm = { ...ctx, sessionKey: "agent:main:qqbot:direct:sender",
      requester: { ...ctx.requester, sourceMessageId: "private" } };
    hooks.message_received({ senderId: dm.senderId, messageId: "private", content: link }, dm);
    const directCall = { ...tool, toolCallId: "direct", params: { url: link } };
    assert.equal(hooks.before_tool_call(directCall, dm), undefined);
    const privateRunner = tools.get("hoshino_watch_video")(dm);
    const privateResult = await privateRunner.execute("direct", directCall.params, signal);
    assert.equal(privateResult.details.source.value, link);
    assert.deepEqual(privateResult.details.options, {});

    // A protected group must not start a job through either ingress hook before admission.
    const key = Symbol.for("openclaw.qqGroupOwnerGuard");
    const group = { ...ctx, sessionKey: "agent:main:qqbot:group:example", conversationId: "group:example",
      messageId: "guarded" };
    const event = { messageId: group.messageId, senderId: group.senderId, content: link };
    api.config = { plugins: { entries: { "qq-group-owner-guard": { enabled: true } } } };
    let admissions = 0;
    api.runtime = { subagent: { run: async () => ({ runId: "worker-" + ++admissions }) } };
    const before = globalThis.__testWatchCalls;
    hooks.message_received(event, group);
    assert.equal(await hooks.before_dispatch(event, group), undefined);
    try {
      globalThis[key] = { registrationMode: "full", canAutoWatchGroupVideo: () => false };
      assert.equal(await hooks.before_dispatch(event, group), undefined);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(globalThis.__testWatchCalls, before);
      assert.equal(admissions, 0);
      globalThis[key].canAutoWatchGroupVideo = request =>
        Object.isFrozen(request.requester) && request.requester.targetId === "example";
      assert.deepEqual(await hooks.before_dispatch(event, group), { handled: true });
      assert.equal(admissions, 1);
      assert.equal(globalThis.__testWatchCalls, before + 1);
    } finally {
      delete globalThis[key];
      delete globalThis.__testWatchCalls;
    }
  } finally {
    mock.deregister();
  }
});
