import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

const direct = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
const short = "https://b23.tv/fixture";
const youtube = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const douyin = "https://v.douyin.com/Abc123Xyz12/";
const douyinConfig = "test-douyin.json";
const attachment = join(tmpdir(), "fixture-video.mp4");
const python = "offline-test-python";
const sshConfig = "test-ssh.json";
const sample = { start: 1.5, end: 4.75, frames: 3 };
const sampleArgs = ["--start", "1.5", "--end", "4.75", "--frames", "3"];
const frameTimes = [1.5, 3, 4.5];
const jpeg = "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEsAAQEAAAAAAAAAAAAAAAAAAAAIAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAgACAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8An8AH/9k=";

const sdk = registerHooks({ resolve(specifier, context, next) {
  const shims = {
    "openclaw/plugin-sdk/plugin-entry":
      "export const definePluginEntry = d => d, buildJsonPluginConfigSchema = jsonSchema => ({jsonSchema});",
    "openclaw/plugin-sdk/runtime-store":
      "export function createPluginRuntimeStore() {let v; return {tryGetRuntime:()=>v,setRuntime:n=>{v=n}};}",
    "openclaw/plugin-sdk/webhook-request-guards": "export const runDetachedWebhookWork = work => Promise.resolve().then(work);",
  };
  const shim = shims[specifier];
  if (!shim) return next(specifier, context);
  return { url: `data:text/javascript,${encodeURIComponent(shim)}`, shortCircuit: true };
} });
let plugin;
try { ({ default: plugin } = await import("../index.js")); } finally { sdk.deregister(); }

function writeEvidence(output, bilibiliComments, asr = { status: "not_requested", segments: [] }) {
  mkdirSync(join(output, "frames"), { recursive: true });
  const frames = frameTimes.map((time_s, i) => {
    const path = `frames/${i + 1}.jpg`;
    writeFileSync(join(output, path), Buffer.from(jpeg, "base64"));
    return { time_s, path };
  });
  writeFileSync(join(output, "evidence.json"), JSON.stringify({
    duration_s: 6, range_s: [1.5, 4.75], frames,
    audio_streams: [], subtitles: [], asr,
    bilibili_comments: bilibiliComments,
  }));
}

// Keep the real plugin hooks, routing, filesystem validation and result builder.
// Every worker launch is intercepted, including any unexpected fallback.
function mockWorkers(t, remoteFailure, douyinReply, bilibiliComments, asr) {
  const calls = [];
  const stub = t.mock.method(childProcess, "spawn", (program, [scriptPath, ...args], { env }) => {
    assert.equal(program, python);
    const script = basename(scriptPath);
    const work = dirname(args[args.indexOf("--output") + 1]);
    assert.deepEqual([env.TMP, env.TEMP, env.TMPDIR], [work, work, work]);
    calls.push({ script, args, work });
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      const output = args[args.indexOf("--output") + 1];
      let receipt;
      let code = 0;
      if (script === "ssh_frames.py" && remoteFailure) {
        ({ receipt, code } = remoteFailure);
      } else if (script === "ssh_frames.py") {
        writeEvidence(output, bilibiliComments, asr);
        receipt = { status: "ok", route: "ssh_frames", part: 2 };
      } else if (script === "ssh_douyin.py" && douyinReply?.evidence) {
        // A separate range request can start its own acquisition before either worker completes.
        const batch = calls.filter(call => call.work === work);
        assert.deepEqual(batch.slice(0, 2).map(call => call.script), ["acquire_video.py", "ssh_douyin.py"]);
        mkdirSync(output);
        for (const name of douyinReply.gallery ?? []) {
          writeFileSync(join(output, name), Buffer.from(jpeg, "base64"));
        }
        writeFileSync(join(output, "evidence.json"), JSON.stringify(douyinReply.evidence));
        receipt = { status: "ok", route: "ssh_douyin" };
      } else if (script === "acquire_video.py" && douyinReply?.acquireReason) {
        code = 1;
        receipt = { status: "unavailable", reason: douyinReply.acquireReason };
      } else if (script === "acquire_video.py") {
        mkdirSync(output);
        const media_path = join(output, "fixture.mp4");
        writeFileSync(media_path, "stand-in for acquired media");
        receipt = { status: "ok", media_path };
      } else if (script === "inspect_video.py") {
        writeEvidence(output, undefined, asr);
        receipt = { frames: frameTimes.length };
      } else {
        code = 1;
        receipt = { status: "unavailable", reason: "unexpected_worker" };
      }
      proc.stdout.end(JSON.stringify(receipt));
      proc.stderr.end();
      proc.emit("close", code);
    });
    return proc;
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  return calls;
}

let sequence = 0;
async function fromQQ(value, config = {}, options = {}) {
  const id = String(++sequence);
  const hooks = {};
  let requestedSession;
  let workerRun;
  const api = {
    tools: new Map(),
    registerTool(factory, options) { this.tools.set(options.name, factory); },
    pluginConfig: { pythonPath: python, ...config },
    on: (name, fn) => { hooks[name] = fn; },
    runtime: { subagent: { async run(request) {
      requestedSession = request.sessionKey;
      workerRun = request.idempotencyKey;
      return { sessionKey: request.sessionKey, runId: workerRun };
    } } },
  };
  plugin.register(api);
  const ctx = {
    sessionKey: "agent:main:qqbot:group:router", channelId: "qqbot", accountId: "account", senderId: "sender",
    runId: id, requester: { channel: "qqbot", trigger: "user", accountId: "account", senderId: "sender", sourceMessageId: id },
  };
  const isFile = value === attachment;
  const event = { messageId: id, senderId: ctx.senderId, content: isFile ? "" : value,
    sessionKey: ctx.sessionKey, channel: "qqbot", isGroup: true,
    media: isFile ? [{ path: value, contentType: "video/mp4" }] : [] };
  const inbound = { ...ctx, messageId: id, conversationId: "qqbot:group:router" };
  hooks.message_received(event, inbound);
  assert.deepEqual(await hooks.before_dispatch(event, inbound), { handled: true });
  assert.equal(typeof requestedSession, "string");
  const worker = { sessionKey: requestedSession, runId: workerRun };
  const runner = api.tools.get("hoshino_video_evidence")(worker);
  assert.equal(hooks.before_tool_call({ toolName: runner.name, toolCallId: id, params: options }, worker), undefined);
  const result = await runner.execute(id, options, new AbortController().signal);
  hooks.agent_end({}, worker);
  return result;
}

function assertEvidence(result) {
  assert.equal(result.details.status, "frames_returned", result.content[0]?.text);
  assert.deepEqual(result.details.frameTimes, frameTimes);
  assert.deepEqual(result.details.range, [sample.start, sample.end]);
  const images = result.content.filter(part => part.type === "image");
  assert.equal(images.length, sample.frames);
  for (const image of images) assert.deepEqual(image, { type: "image", mimeType: "image/jpeg", data: jpeg });
}

const ssh = { biliMode: "ssh-frames", sshConfigPath: sshConfig };

test("a configured QQ attachment, public link and SSH share forward only the key path to the ASR worker", async t => {
  const transcript = { provider: "mimo-v2.5-asr", status: "partial",
    segments: [{ start_s: 1.5, end_s: 4.75, text: "看结尾的反转" }] };
  const calls = mockWorkers(t, undefined, undefined, undefined, transcript);
  const mimoAsrKeyFile = join(tmpdir(), "private-asr-key");
  for (const [source, config] of [[attachment, {}], [douyin, {}], [short, ssh]]) {
    const result = await fromQQ(source, { ...config, mimoAsrKeyFile });
    assertEvidence(result);
    assert.equal(result.details.asrProvider, transcript.provider);
    assert.equal(result.details.asrStatus, "partial");
    const speech = result.content.find(part => part.type === "text" && part.text.startsWith("MiMo "));
    assert.match(speech?.text, /MiMo.*\n1\.50–4\.75s "看结尾的反转"/u);
    assert.equal(JSON.stringify(result).includes("private-asr-key"), false);
  }
  assert.deepEqual(calls.map(call => call.script),
    ["inspect_video.py", "acquire_video.py", "inspect_video.py", "ssh_frames.py"]);
  for (const { script, args } of calls) {
    if (script === "acquire_video.py") assert.equal(args.includes(mimoAsrKeyFile), false);
    else assert.equal(args[args.indexOf("--mimo-key-file") + 1], mimoAsrKeyFile);
  }
});

for (const [name, url] of [["Bilibili", direct], ["b23", short]]) {
  test(`an unmentioned ${name} share uses the configured SSH worker and reuses the result`, async t => {
    const calls = mockWorkers(t);
    const result = await fromQQ(url, ssh);
    assert.deepEqual(calls.map(call => call.script), ["ssh_frames.py"]);
    const args = calls[0].args;
    assert.equal(basename(args[2]), "evidence");
    assert.deepEqual(args, [url, "--output", args[2], "--ssh-config", sshConfig]);
    assertEvidence(result);
    assert.equal(result.details.route, "ssh_frames");
    assert.equal(result.details.part, 2);
  });
}

for (const [name, remoteFailure] of [
  ["worker error", { code: 1, receipt: { status: "unavailable", reason: "remote_failed" } }],
  ["wrong receipt route", { code: 0, receipt: { status: "ok", route: "local", media_path: "fixture.mp4" } }],
]) {
  test(`SSH ${name} returns no images and never launches acquisition or local decoding`, async t => {
    const calls = mockWorkers(t, remoteFailure);
    const result = await fromQQ(short, ssh);
    assert.deepEqual(calls.map(call => call.script), ["ssh_frames.py"]);
    assert.equal(result.isError, true);
    assert.equal(result.details.status, "unavailable");
    assert.ok(result.content.every(part => part.type === "text"));
  });
}

test("default mode acquires Bilibili media and hands the downloaded path to local inspection", async t => {
  const calls = mockWorkers(t);
  const result = await fromQQ(direct);
  assert.deepEqual(calls.map(call => call.script), ["acquire_video.py", "inspect_video.py"]);
  const [acquire, inspect] = calls.map(call => call.args);
  assert.deepEqual(acquire, [direct, "--output", acquire[2]]);
  assert.deepEqual(inspect, [join(acquire[2], "fixture.mp4"), "--output", inspect[2]]);
  assertEvidence(result);
  assert.equal(result.details.route, undefined);
});

for (const config of [{}, ssh]) {
  test(`another platform uses ordinary acquisition and inspection in ${config.biliMode || "default"} mode`, async t => {
    const calls = mockWorkers(t);
    const result = await fromQQ(youtube, config);
    assert.deepEqual(calls.map(call => call.script), ["acquire_video.py", "inspect_video.py"]);
    const [acquire, inspect] = calls.map(call => call.args);
    assert.deepEqual(acquire, [youtube, "--output", acquire[2]]);
    assert.deepEqual(inspect, [join(acquire[2], "fixture.mp4"), "--output", inspect[2]]);
    assertEvidence(result);
  });
}

test("a QQ file with empty text goes directly to local inspection", async t => {
  const calls = mockWorkers(t);
  const result = await fromQQ(attachment);
  assert.deepEqual(calls.map(call => call.script), ["inspect_video.py"]);
  const args = calls[0].args;
  assert.deepEqual(args, [attachment, "--output", args[2]]);
  assertEvidence(result);
});

test("the detached viewer can refine the time range without blocking the inbound conversation", async t => {
  const calls = mockWorkers(t);
  const result = await fromQQ(direct, ssh, sample);
  assert.deepEqual(calls.map(call => call.script), ["ssh_frames.py", "ssh_frames.py"]);
  const requested = calls.find(call => call.args.includes("--start")).args;
  assert.deepEqual(requested, [direct, "--output", requested[2], ...sampleArgs, "--ssh-config", sshConfig]);
  assertEvidence(result);
});

test("Bilibili returns a bounded comment sample alongside the frames", async t => {
  mockWorkers(t, undefined, undefined, {
    comments_status: "ok",
    comments: [{ text: "这里换成了手绘镜头 https://example.invalid/", likes: 12, author: "private-identifier" }],
  });
  const result = await fromQQ(direct, ssh);
  assertEvidence(result);
  assert.equal(result.details.commentsStatus, "ok");
  assert.equal(result.details.commentsCount, 1);
  assert.match(result.content.at(-1).text, /^B 站第一页公开评论/u);
  assert.match(result.content.at(-1).text, /"text":"这里换成了手绘镜头 \[链接\]","likes":12/u);
  assert.doesNotMatch(JSON.stringify(result), /example\.invalid|private-identifier/u);
});

test("Douyin uses ordinary video evidence and starts the remote comments worker in parallel", async t => {
  const calls = mockWorkers(t, undefined, {
    evidence: { status: "ok", media_kind: "video", comments_status: "ok", items: [],
      comments: [{ text: "第一段剪得很紧凑 https://example.invalid/click", likes: 5, author: "private-identifier" }] },
  });
  const result = await fromQQ(douyin, { douyinSshConfigPath: douyinConfig });
  assert.deepEqual(calls.map(call => call.script), ["acquire_video.py", "ssh_douyin.py", "inspect_video.py"]);
  const args = calls[1].args;
  assert.deepEqual(args, [douyin, "--output", args[2], "--ssh-config", douyinConfig]);
  assertEvidence(result);
  assert.equal(result.details.commentsStatus, "ok");
  assert.equal(result.details.commentsCount, 1);
  assert.match(result.content.at(-1).text, /"text":"第一段剪得很紧凑 \[链接\]","likes":5/u);
  assert.doesNotMatch(JSON.stringify(result), /example\.invalid|private-identifier|test-douyin/u);
});

test("Douyin note returns real images and login status when ordinary video acquisition has no media", async t => {
  const calls = mockWorkers(t, undefined, {
    acquireReason: "douyin_note_unavailable",
    gallery: ["item-01.jpg", "item-03.jpg"],
    evidence: { status: "partial", media_kind: "carousel", comments_status: "login_required", comments: [],
      items: [
        { kind: "image", index: 1, path: "item-01.jpg" },
        { kind: "image", index: 3, path: "item-03.jpg" },
        { kind: "image", index: 1, path: "item-01.jpg" },
        { kind: "image", index: 4, path: "item-03.jpg" },
      ] },
  });
  const result = await fromQQ(douyin, { douyinSshConfigPath: douyinConfig });
  assert.deepEqual(calls.map(call => call.script), ["acquire_video.py", "ssh_douyin.py"]);
  assert.deepEqual(result.details, { status: "carousel_returned", imageCount: 2, commentsStatus: "login_required",
    commentsCount: 0 });
  assert.deepEqual(result.content.filter(part => part.type === "image"),
    Array.from({ length: 2 }, () => ({ type: "image", mimeType: "image/jpeg", data: jpeg })));
  assert.deepEqual(result.content.filter(part => part.text?.startsWith("抖音图文 ·")).map(part => part.text),
    ["抖音图文 · 第 1 张", "抖音图文 · 第 3 张"]);
  assert.match(result.content.at(-1).text, /需要登录/u);
});

test("an unavailable remote comments worker preserves successful Douyin video", async t => {
  const calls = mockWorkers(t);
  const result = await fromQQ(douyin, { douyinSshConfigPath: douyinConfig });
  assert.deepEqual(calls.map(call => call.script), ["acquire_video.py", "ssh_douyin.py", "inspect_video.py"]);
  assertEvidence(result);
  assert.equal(result.details.commentsStatus, "unavailable");
  assert.match(result.content.at(-1).text, /未能读取/u);
});

test("Douyin distinguishes an empty comment section from unavailable comments", async t => {
  mockWorkers(t, undefined, {
    evidence: { status: "ok", media_kind: "video", comments_status: "empty", comments: [], items: [] },
  });
  const result = await fromQQ(douyin, { douyinSshConfigPath: douyinConfig });
  assertEvidence(result);
  assert.equal(result.details.commentsStatus, "empty");
  assert.match(result.content.at(-1).text, /没有返回评论/u);
});

test("Douyin labels comments as partial evidence when the video itself is unavailable", async t => {
  mockWorkers(t, undefined, {
    acquireReason: "douyin_access_required",
    evidence: { status: "partial", media_kind: "video", comments_status: "ok",
      comments: [{ text: "想知道背景音乐是什么" }], items: [] },
  });
  const result = await fromQQ(douyin, { douyinSshConfigPath: douyinConfig });
  assert.deepEqual(result.details, { status: "comments_returned", commentsStatus: "ok", commentsCount: 1 });
  assert.ok(result.content.every(part => part.type === "text"));
  assert.match(result.content[0].text, /没有.*可播放的视频/u);
  assert.match(result.content.at(-1).text, /想知道背景音乐是什么/u);
});

test("the Douyin remote worker is opt-in and source revisits do not start it twice", async t => {
  const calls = mockWorkers(t, undefined, {
    evidence: { status: "ok", media_kind: "video", comments_status: "empty", comments: [], items: [] },
  });
  const direct = await fromQQ(douyin);
  assertEvidence(direct);
  assert.equal(direct.details.commentsStatus, undefined);
  assert.deepEqual(calls.map(call => call.script), ["acquire_video.py", "inspect_video.py"]);
  calls.length = 0;
  const revisit = await fromQQ(douyin, { douyinSshConfigPath: douyinConfig }, sample);
  assertEvidence(revisit);
  assert.equal(revisit.details.commentsStatus, undefined);
  assert.equal(calls.filter(call => call.script === "ssh_douyin.py").length, 1);
});
