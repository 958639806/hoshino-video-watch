import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

const direct = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
const short = "https://b23.tv/fixture";
const youtube = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const attachment = join(tmpdir(), "fixture-video.mp4");
const python = "offline-test-python";
const sshConfig = "test-ssh.json";
const sample = { start: 1.5, end: 4.75, frames: 3 };
const sampleArgs = ["--start", "1.5", "--end", "4.75", "--frames", "3"];
const frameTimes = [1.5, 3, 4.5];
const jpeg = "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEsAAQEAAAAAAAAAAAAAAAAAAAAIAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAgACAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8An8AH/9k=";

const sdk = registerHooks({ resolve(specifier, context, next) {
  if (specifier !== "openclaw/plugin-sdk/tool-plugin") return next(specifier, context);
  const shim = "export function defineToolPlugin(d) { return { register(api) { api.tools = d.tools(x => x); } }; }";
  return { url: `data:text/javascript,${encodeURIComponent(shim)}`, shortCircuit: true };
} });
let plugin;
try { ({ default: plugin } = await import("../index.js")); } finally { sdk.deregister(); }

function writeEvidence(output) {
  mkdirSync(join(output, "frames"), { recursive: true });
  const frames = frameTimes.map((time_s, i) => {
    const path = `frames/${i + 1}.jpg`;
    writeFileSync(join(output, path), Buffer.from(jpeg, "base64"));
    return { time_s, path };
  });
  writeFileSync(join(output, "evidence.json"), JSON.stringify({
    duration_s: 6, range_s: [1.5, 4.75], frames,
    audio_streams: [], subtitles: [], asr: { status: "not_requested", segments: [] },
  }));
}

// Keep the real plugin hooks, routing, filesystem validation and result builder.
// Every worker launch is intercepted, including any unexpected fallback.
function mockWorkers(t, remoteFailure) {
  const calls = [];
  const stub = t.mock.method(childProcess, "spawn", (program, [scriptPath, ...args]) => {
    assert.equal(program, python);
    const script = basename(scriptPath);
    calls.push({ script, args });
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      const output = args[args.indexOf("--output") + 1];
      let receipt;
      let code = 0;
      if (script === "ssh_frames.py" && remoteFailure) {
        ({ receipt, code } = remoteFailure);
      } else if (script === "ssh_frames.py") {
        writeEvidence(output);
        receipt = { status: "ok", route: "ssh_frames", part: 2 };
      } else if (script === "acquire_video.py") {
        mkdirSync(output);
        const media_path = join(output, "fixture.mp4");
        writeFileSync(media_path, "stand-in for acquired media");
        receipt = { status: "ok", media_path };
      } else if (script === "inspect_video.py") {
        writeEvidence(output);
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
  const runner = api.tools.find(tool => tool.name === "hoshino_video_evidence").factory({ api, toolContext: worker });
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
