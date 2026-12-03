import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import { runDetachedWebhookWork } from "openclaw/plugin-sdk/webhook-request-guards";
import { createAutomaticWatch } from "./automatic.js";
import { createVideoDispatch } from "./background-dispatch.js";
import { createBindings, validateOptions } from "./binding.js";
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
const configSchema = {
  type: "object", additionalProperties: false,
  properties: {
    pythonPath: { type: "string", minLength: 1 },
    asrModel: { type: "string", minLength: 1 },
    sshConfigPath: { type: "string", minLength: 1 },
    douyinSshConfigPath: { type: "string", minLength: 1 },
    biliMode: { type: "string", enum: ["direct", "ssh-frames"] },
  },
};

function resolveOrigin(event, ctx) {
  const key = Symbol.for("openclaw.qqControlledMediaJobs.v1");
  const manager = globalThis[key] || process[key];
  const snapshot = { sessionKey: ctx.sessionKey, runId: ctx.runId || event.runId, requester: ctx.requester };
  try {
    if (manager?.scoped?.(snapshot)) return manager.originFor(snapshot.requester, snapshot);
  } catch { /* This optional host capability can only resolve a verified alias. */ }
}

// The host can load the hook and tool factory through separate module instances.
const stateKey = Symbol.for("openclaw.hoshino-video-watch.state.v6");
const { bindings, automatic, background } = process[stateKey] ??= {
  bindings: createBindings({ resolveOrigin }),
  automatic: createAutomaticWatch(watchVideo),
  background: createVideoDispatch({ detach: runDetachedWebhookWork }),
};

const pendingResult = (busy = false) => ({
  content: [{ type: "text", text: busy ? "视频处理队列暂满。本轮请继续回应其他话题。" :
    "视频正在后台处理。本轮可继续回应其他话题，画面和台词以实际取得的证据为准。" }],
  details: { status: busy ? "busy" : "processing" },
});

const entry = defineToolPlugin({
  id: "hoshino-video-watch", name: "星野看视频", description, configSchema,
  tools: tool => [tool({
    name, label: "看视频", description, parameters,
    factory: ({ api, toolContext }) => {
      if (toolContext.sandboxed) return null;
      return {
        name, label: "看视频", description, parameters,
        async execute(callId, args, signal) {
          signal?.throwIfAborted();
          toolContext.assertInvocationCurrent?.();
          const { target, options } = bindings.take(callId, args, toolContext);
          const config = api.pluginConfig || {};
          const scoped = Object.keys(options).length ?
            { ...target, key: JSON.stringify([target.key, options.start, options.end, options.frames]), options } : target;
          const ready = automatic.status(scoped) === "ready";
          if (!ready) {
            automatic.prepare([scoped], config);
            return pendingResult(!automatic.status(scoped));
          }
          const result = await automatic.take(scoped, {}, config, signal);
          signal?.throwIfAborted();
          toolContext.assertInvocationCurrent?.();
          return result ?? pendingResult(true);
        },
      };
    },
  }), tool({
    name: evidenceTool, label: "视频画面证据", description: evidenceDescription,
    parameters,
    factory: ({ api, toolContext }) => {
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
          const config = api.pluginConfig || {};
          const prepared = await automatic.take(target, options, config, signal);
          signal?.throwIfAborted();
          const result = prepared ?? await watchVideo(target.source, options, config, signal);
          signal?.throwIfAborted();
          toolContext.assertInvocationCurrent?.();
          background.noteEvidence(toolContext.sessionKey, worker, result?.details);
          return result;
        },
      };
    },
  })],
});

const registerTools = entry.register;
entry.register = api => {
  api.on("message_received", (event, ctx) => {
    automatic.prepare(bindings.receive(event, ctx), api.pluginConfig || {});
  });
  api.on("before_dispatch", (event, ctx) => background.dispatch(api, event, ctx, bindings.dispatchTargets(event, ctx)),
    { eligibleTriggers: ["user"] });
  api.on("before_prompt_build", (event, ctx) => background.worker(ctx.sessionKey) ?
    { toolsAllow: [evidenceTool] } : bindings.hint(event, ctx));
  api.on("before_tool_call", (event, ctx) => background.guard(event, ctx) ?? bindings.bind(event, ctx),
    { priority: 100 });
  api.on("after_tool_call", bindings.clear);
  api.on("agent_end", background.finish);
  registerTools(api);
};
export default entry;
