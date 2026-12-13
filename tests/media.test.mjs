import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { watchVideo } from "../watch.js";

const pythonPath = process.env.HOSHINO_WATCH_PYTHON || (process.platform === "win32" ? "python" : "python3");
const ffmpeg = process.env.FFMPEG || "ffmpeg";
const ffprobe = process.env.FFPROBE || "ffprobe";
const asrModel = process.env.HOSHINO_WATCH_ASR_MODEL;

function run(program, args, input) {
  return spawnSync(program, args, { input, timeout: 20_000, windowsHide: true });
}

const missing = [
  [pythonPath, "--version", "HOSHINO_WATCH_PYTHON"],
  [ffmpeg, "-version", "FFMPEG"],
  [ffprobe, "-version", "FFPROBE"],
].filter(([program, flag]) => run(program, [flag]).status !== 0).map(([, , variable]) => variable);
const skipMedia = missing.length ? `Missing executable(s), configure ${missing.join(", ")}` : false;
let directory;
let fixture;
let source;

before(async () => {
  if (skipMedia) return;
  directory = await mkdtemp(join(tmpdir(), "hoshino-media-test-"));
  fixture = join(directory, "misleading-title.mp4");
  source = { kind: "file", value: fixture };
  const shots = [
    "color=c=0x222222:size=360x204:rate=12:duration=6",
    "drawbox=x=40:y=70:w=64:h=64:color=0xe53935:t=fill:enable='lt(n,30)'",
    "drawbox=x=148:y=70:w=64:h=64:color=0xf4c20d:t=fill:enable='between(n,30,34)'",
    "drawbox=x=256:y=70:w=64:h=64:color=0x235cf4:t=fill:enable='gte(n,35)'",
  ].join(",");
  const { status, stderr } = run(ffmpeg, [
    "-v", "error", "-f", "lavfi", "-i", shots,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=6",
    "-c:v", "mpeg4", "-q:v", "3", "-threads", "1", "-c:a", "aac", "-t", "6", fixture,
  ]);
  assert.equal(status, 0, stderr?.toString());
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

// The source has 30 frames of red at the left, 5 of yellow in the center, then blue at the right.
// Decode the actual tool payload to RGB. A constant thumbnail, missing image or swapped timestamp fails.
function squareInJpeg(part) {
  assert.equal(part.type, "image");
  assert.equal(part.mimeType, "image/jpeg");
  const jpeg = Buffer.from(part.data, "base64");
  assert.deepEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
  const { status, stdout: rgb, stderr } = run(ffmpeg, [
    "-v", "error", "-f", "mjpeg", "-i", "pipe:0", "-frames:v", "1",
    "-vf", "scale=60:34", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
  ], jpeg);
  assert.equal(status, 0, stderr?.toString());
  assert.equal(rgb.length, 60 * 34 * 3);
  const boxes = { red: [], yellow: [], blue: [] };
  for (let p = 0; p < 60 * 34; p++) {
    const [r, g, b] = rgb.subarray(3 * p, 3 * p + 3);
    if (r > 150 && g < 110 && b < 110) boxes.red.push(p);
    if (r > 180 && g > 130 && g < 220 && b < 70) boxes.yellow.push(p);
    if (r < 100 && g < 140 && b > 130) boxes.blue.push(p);
  }
  const matches = Object.entries(boxes).filter(([, pixels]) => pixels.length >= 80);
  assert.equal(matches.length, 1, "expected a single saturated square");
  const [color, pixels] = matches[0];
  const xs = pixels.map(p => p % 60);
  const ys = pixels.map(p => Math.floor(p / 60));
  const width = Math.max(...xs) - Math.min(...xs) + 1;
  const height = Math.max(...ys) - Math.min(...ys) + 1;
  assert.ok(Math.abs(width - height) <= 2 && pixels.length >= width * height * 0.8);
  const centerX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const expectedX = { red: 12, yellow: 30, blue: 48 }[color];
  assert.ok(Math.abs(centerX - expectedX) <= 2, `${color} square at x=${centerX}`);
  return color;
}

function sourceTimestamps() {
  const { status, stdout, stderr } = run(ffprobe, [
    "-v", "error", "-select_streams", "v:0", "-show_frames",
    "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", fixture,
  ]);
  assert.equal(status, 0, stderr?.toString());
  const pts = JSON.parse(stdout).frames.map(frame => Number(frame.best_effort_timestamp_time));
  assert.equal(pts.length, 72);
  return pts;
}

function checkFrames(result, pts, range, expectedCount) {
  assert.equal(result.details.status, "frames_returned", result.content[0]?.text);
  assert.deepEqual(result.details.range, range);
  const times = result.details.frameTimes;
  assert.equal(times.length, expectedCount);
  assert.equal(result.content.filter(part => part.type === "image").length, expectedCount);
  return times.map((time, i) => {
    assert.ok(time >= range[0] && time < range[1], `frame ${i + 1} outside requested range`);
    assert.ok(i === 0 || time > times[i - 1]);
    const n = pts.findIndex(value => Math.abs(value - time) < 0.000002);
    assert.ok(n >= 0, `${time}s is not a source presentation timestamp`);
    const label = result.content[1 + 2 * i];
    assert.equal(label.type, "text");
    assert.equal(label.text, `F${i + 1} · ${time.toFixed(3)}s`);
    const expected = n < 30 ? "red" : n < 35 ? "yellow" : "blue";
    const actual = squareInJpeg(result.content[2 + 2 * i]);
    assert.equal(actual, expected, `pixel evidence at ${time}s`);
    return actual;
  });
}

test("watchVideo returns timestamped JPEG evidence for all three shots in the misleadingly named clip",
  { skip: skipMedia }, async () => {
    const tempRoot = join(directory, "state", "tmp", "hoshino-video-watch");
    const result = await watchVideo(source, { frames: 8 }, { pythonPath, tempRoot });
    assert.deepEqual(await readdir(tempRoot), []);
    const colors = checkFrames(result, sourceTimestamps(), [0, 6], 8);
    assert.deepEqual([...new Set(colors)], ["red", "yellow", "blue"]);
    assert.equal(result.details.duration, 6);
    assert.equal(result.details.audioStreams, 1);
    assert.equal(result.details.asrStatus, "not_requested");
  });

test("revisiting off-grid intervals returns their own actual source frames",
  { skip: skipMedia }, async () => {
    const pts = sourceTimestamps();
    for (const [start, end, color] of [[2.51, 2.9, "yellow"], [4.38, 5.05, "blue"]]) {
      const result = await watchVideo(source, { start, end, frames: 3 }, { pythonPath });
      assert.deepEqual(checkFrames(result, pts, [start, end], 3), [color, color, color]);
    }
  });

test("a file with a video extension and invalid media bytes produces no image evidence",
  { skip: skipMedia }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "hoshino-invalid-media-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const invalid = join(dir, "red-square.mp4");
    await writeFile(invalid, "this attachment has no video stream");
    const result = await watchVideo({ kind: "file", value: invalid }, {}, { pythonPath });
    assert.equal(result.isError, true);
    assert.equal(result.details.status, "unavailable");
    assert.equal(result.content.some(part => part.type === "image"), false);
    assert.match(result.content[0].text, /解码/u);
  });

test("an unreadable MiMo key preserves timestamped frames", { skip: skipMedia }, async () => {
  const result = await watchVideo(source, { frames: 2 },
    { pythonPath, mimoAsrKeyFile: join(directory, "missing.key") });
  assert.equal(result.details.status, "frames_returned", result.content[0]?.text);
  assert.equal(result.details.asrStatus, "unavailable");
  assert.equal(result.content.filter(part => part.type === "image").length, 2);
  assert.doesNotMatch(JSON.stringify(result), /missing\.key/);
});

test("the configured local ASR handles an audio track without fabricating speech",
  { skip: skipMedia || (!asrModel && "Set HOSHINO_WATCH_ASR_MODEL to a local faster-whisper model") }, async t => {
    if (!existsSync(join(asrModel, "model.bin"))) return t.skip("Missing local ASR model.bin");
    if (run(pythonPath, ["-c", "import faster_whisper"]).status !== 0)
      return t.skip("Install faster-whisper in HOSHINO_WATCH_PYTHON to test ASR");
    const result = await watchVideo(source, { frames: 2 }, { pythonPath, asrModel });
    assert.equal(result.details.status, "frames_returned", result.content[0]?.text);
    assert.equal(result.details.asrStatus, "ok");
    assert.equal(result.details.audioStreams, 1);
    assert.equal(result.content.some(part =>
      part.type === "text" && part.text.startsWith("本地语音识别\n")), false);
  });
