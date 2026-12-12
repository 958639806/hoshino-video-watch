import { isAbsolute, join } from "node:path";
import { buildJsonPluginConfigSchema, definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { runDetachedWebhookWork } from "openclaw/plugin-sdk/webhook-request-guards";
import { createAutomaticWatch } from "./automatic.js";
import { createVideoDispatch } from "./background-dispatch.js";
import { createBindings, qqGroupConversation, validateOptions } from "./binding.js";
import { watchVideo } from "./watch.js";

const name = "hoshino_watch_video";
const evidenceTool = "hoshino_video_evidence";
const description = "读取当前 QQ 消息的视频附件或平台视频，返回带时间的实际画面和可获取的字幕或语音转写。";
const evidenceDescription = "读取本次后台观看任务的实际画面、带时间戳的字幕，以及可获取的公开评论样本。";
const parameters = {
  type: "object",
  additionalProperties: false,
  properties: {
    sourceIndex: { type: "integer", minimum: 1, description: "本条消息里的视频序号，从 1 开始。唯一来源可省略。" },
    start: { type: "number", minimum: 0, description: "观察片段的起点，单位为视频中的秒数。" },
    end: { type: "number", exclusiveMinimum: 0, description: "观察片段的终点，单位为视频中的秒数。" },
    frames: { type: "integer", minimum: 2, maximum: 32, description: "本次希望抽取的帧数。" },
  },
};
const watchParameters = { ...parameters, properties: { ...parameters.properties,
  url: { type: "string", maxLength: 4096, description: "仅可选用当前 QQ 原消息中已有的完整视频链接。与 sourceIndex 同时传入时须指向同一视频。" },
} };
function resolveOrigin(event, ctx) {
  const key = Symbol.for("openclaw.qqControlledMediaJobs.v1");
  const manager = globalThis[key];
  const snapshot = { sessionKey: ctx.sessionKey, runId: ctx.runId || event.runId, requester: ctx.requester };
  try {
    if (manager?.scoped?.(snapshot)) return manager.originFor(snapshot.requester, snapshot);
  } catch { /* This optional host capability can only resolve a verified alias. */ }
}

const groupOwnerGuardId = "qq-group-owner-guard";
const groupOwnerGuardKey = Symbol.for("openclaw.qqGroupOwnerGuard");
const qqGroupSession = /^agent:[a-z0-9_-]+:qqbot:group:([a-z0-9_-]+)$/iu;

function usesGroupOwnerGuard(api, ctx) {
  return ctx?.channelId === "qqbot" && qqGroupSession.test(ctx.sessionKey || "") &&
    (Object.hasOwn(api.config?.plugins?.entries ?? {}, groupOwnerGuardId) ||
      Object.hasOwn(globalThis, groupOwnerGuardKey));
}

function allowsGroupVideo(api, ctx) {
  if (!usesGroupOwnerGuard(api, ctx)) return true;
  const guard = Object.getOwnPropertyDescriptor(globalThis, groupOwnerGuardKey)?.value;
  const routeGroup = qqGroupConversation(ctx.conversationId)?.slice("group:".length);
  const [, sessionGroup] = qqGroupSession.exec(ctx.sessionKey);
  if (!routeGroup || routeGroup.toLowerCase() !== sessionGroup.toLowerCase() ||
      (ctx.trigger !== undefined && ctx.trigger !== "user")) return false;
  try {
    if (guard?.registrationMode !== "full" || typeof guard.canAutoWatchGroupVideo !== "function") return false;
    return guard.canAutoWatchGroupVideo(Object.freeze({
      sessionKey: ctx.sessionKey, trigger: "user",
      requester: Object.freeze({
        channel: "qqbot", trigger: "user", targetId: routeGroup,
        accountId: ctx.accountId, senderId: ctx.senderId, sourceMessageId: ctx.messageId,
        ...(ctx.senderIsOwner === false ? { senderIsOwner: false } : {}),
      }),
    })) === true;
  } catch {
    return false;
  }
}

const runtimeStore = createPluginRuntimeStore({
  pluginId: manifest.id,
  errorMessage: "Video watch has not been registered.",
});

function stateForRegistration(api) {
  const existing = runtimeStore.tryGetRuntime();
  if (existing) return existing;
  const owner = api.lifecycle;
  // Managed callbacks must originate in their own plugin generation after the hook returns.
  const detach = owner?.runInBackgroundContext
    ? work => owner.runInBackgroundContext(() => runDetachedWebhookWork(work))
    : runDetachedWebhookWork;
  const state = {
    bindings: createBindings({ resolveOrigin }),
    automatic: createAutomaticWatch(watchVideo, { runInBackground: owner?.runInBackgroundContext }),
    background: createVideoDispatch({
      detach, signal: owner?.signal,
    }),
  };
  owner?.onDispose?.(state.automatic.close);
  runtimeStore.setRuntime(state);
  return state;
}

const toolDeadlineMs = 24_000;
const pendingResult = () => ({
  content: [{ type: "text", text: "视频正在后台处理。本轮可继续回应其他话题，画面和台词以实际取得的证据为准。" }],
  details: { status: "processing" },
});

const unavailableResult = () => ({
  content: [{ type: "text", text: "这次没能在等待时间内取得实际画面，请稍后重新发送视频或链接。" }],
  details: { status: "unavailable" },
});

function register(api) {
  const { bindings, automatic, background } = stateForRegistration(api);
  const stateDir = api.runtime?.state?.resolveStateDir?.();
  const tempRoot = typeof stateDir === "string" && isAbsolute(stateDir) ? join(stateDir, "tmp", "hoshino-video-watch") : undefined;
  const watchConfig = () => tempRoot ? { ...api.pluginConfig, tempRoot } : api.pluginConfig || {};
  api.registerTool(toolContext => {
    if (toolContext.sandboxed) return null;
    return {
      name, label: "看视频", description, parameters: watchParameters,
      async execute(callId, args, signal) {
        signal?.throwIfAborted();
        toolContext.assertInvocationCurrent?.();
        const { target, options } = bindings.take(callId, args, toolContext);
        const config = watchConfig();
        if (background.isPending(target)) return pendingResult();
        const scoped = Object.keys(options).length ?
          { ...target, key: JSON.stringify([target.key, options.start, options.end, options.frames]), options } : target;
        // Only an admitted group worker has a later delivery path. Otherwise wait for evidence here.
        const deadline = AbortSignal.timeout(toolDeadlineMs);
        const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
        automatic.prepare([scoped], config, { allowReread: true });
        const result = await automatic.take(scoped, {}, config, active, { cancelOnAbort: true });
        signal?.throwIfAborted();
        toolContext.assertInvocationCurrent?.();
        return result ?? unavailableResult();
      },
    };
  }, { name });
  api.registerTool(toolContext => {
    const worker = background.worker(toolContext.sessionKey);
    if (toolContext.sandboxed || !worker) return null;
    let reads = 0;
    return {
      name: evidenceTool, label: "视频画面证据", description: evidenceDescription,
      parameters,
      async execute(_callId, args, signal) {
        signal?.throwIfAborted();
        toolContext.assertInvocationCurrent?.();
        if (background.worker(toolContext.sessionKey) !== worker || ++reads > worker.targets.length + 3)
          throw new Error("后台观看的读取窗口已结束。");
        const { sourceIndex = 1, ...options } = validateOptions(args);
        const target = worker.targets[sourceIndex - 1];
        if (!target) throw new Error("视频序号不在本条消息范围内。");
        const config = watchConfig();
        const prepared = await automatic.take(target, options, config, signal);
        signal?.throwIfAborted();
        const result = prepared ?? await watchVideo(target.source, options, config, signal);
        signal?.throwIfAborted();
        toolContext.assertInvocationCurrent?.();
        background.noteEvidence(toolContext.sessionKey, worker, result?.details);
        return result;
      },
    };
  }, { name: evidenceTool });

  api.on("message_received", (event, ctx) => {
    const targets = bindings.receive(event, ctx);
    // Defer protected group reads until the claiming hook has verified the route.
    if (!usesGroupOwnerGuard(api, ctx)) automatic.prepare(targets, watchConfig());
  });
  api.on("before_dispatch", (event, ctx) => {
    const targets = bindings.dispatchTargets(event, ctx);
    if (!targets.length || !allowsGroupVideo(api, ctx)) return;
    if (usesGroupOwnerGuard(api, ctx)) automatic.prepare(targets, watchConfig());
    return background.dispatch(api, event, ctx, targets);
  });
  api.on("before_prompt_build", (event, ctx) => background.worker(ctx.sessionKey) ?
    { toolsAllow: [evidenceTool] } : bindings.hint(event, ctx));
  api.on("before_tool_call", (event, ctx) => background.guard(event, ctx) ?? bindings.bind(event, ctx),
    { priority: 100 });
  api.on("after_tool_call", bindings.clear);
  api.on("agent_end", background.finish);
}

export default definePluginEntry({
  id: manifest.id, name: manifest.name, description,
  configSchema: buildJsonPluginConfigSchema(manifest.configSchema),
  register,
});
