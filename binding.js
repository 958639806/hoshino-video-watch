import { posix, win32 } from "node:path";
import platformList from "./scripts/platforms.json" with { type: "json" };

const platforms = platformList.platforms.map(({ hosts, path_pattern }) => ({
  hosts, path: new RegExp(`^(?:${path_pattern})$`, "u"),
}));
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 1024;
const videoExt = /\.(?:mp4|mkv|webm|mov|m4v|avi|ts|mts|m2ts|flv|wmv|mpeg|mpg|3gp|ogv)$/iu;
const genericExt = /\.(?:bin|dat|file)$/iu;
const ttl = 30 * 60_000;
const choiceError = "当前 QQ 消息里没有可读取的视频附件或受支持的视频链接。";
const bindingError = "视频工具未能绑定当前 QQ 消息，尚未开始读取视频。";

function videoAttachment(path, mime = "", allowUnknown = true) {
  if (typeof path !== "string" || path.length > 4096 || /[\x00-\x1f]/u.test(path) ||
      !((posix.isAbsolute(path) && !path.startsWith("//")) || /^[A-Za-z]:[\\/]/u.test(path))) return false;
  const type = String(mime || "").toLowerCase().split(";")[0];
  if (type.startsWith("video/")) return true;
  if (type.includes("/") && type !== "application/octet-stream" && type !== "binary/octet-stream") return false;
  const name = win32.basename(path);
  return videoExt.test(name) || (allowUnknown && (genericExt.test(name) || !win32.extname(name)));
}

function linksIn(text) {
  if (typeof text !== "string") return [];
  const matches = text.match(/https?:\/\/[^\s<>"'`\u2e80-\u9fff\uf900-\ufaff【】《》“”‘’（）。，、！？；：]+/giu) || [];
  const links = [];
  for (const raw of matches) {
    try {
      const url = new URL(raw.replace(/[)\],.!?;]+$/u, ""));
      if (url.protocol !== "https:" || url.username || url.password || url.port) continue;
      if (url.pathname === "/watch" && !/^[A-Za-z0-9_-]{11}$/u.test(url.searchParams.get("v") ?? "")) continue;
      if (platforms.some(rule => rule.hosts.includes(url.hostname) && rule.path.test(url.pathname))) {
        links.push(url.href);
      }
    } catch { /* A partial share link offers no usable source. */ }
  }
  return [...new Set(links)];
}

export function validateOptions(params = {}) {
  if (!params || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some(key => !["sourceIndex", "start", "end", "frames"].includes(key))) {
    throw new Error("请用本条消息的视频序号选择来源。");
  }
  const { sourceIndex, start, end, frames } = params;
  if (sourceIndex !== undefined && (!Number.isSafeInteger(sourceIndex) || sourceIndex < 1)) {
    throw new Error("视频序号从 1 开始。");
  }
  if ([start, end].some(value => value !== undefined && (!Number.isFinite(value) || value < 0)) ||
      (end !== undefined && end <= (start ?? 0))) throw new Error("请提供有效的起止秒数，结束时间须晚于开始时间。");
  if (frames !== undefined && (!Number.isInteger(frames) || frames < 2 || frames > 32)) {
    throw new Error("抽帧数量须为 2 到 32 的整数。");
  }
  return { ...params };
}

function principal(event, ctx, prompt = false) {
  const r = ctx.requester;
  // Agent hooks can use channelId for the raw conversation ID.
  const hookChannel = ctx.channel ?? ctx.messageProvider;
  const channel = r?.channel ?? hookChannel ?? (prompt ? ctx.channelId : undefined);
  const account = r?.accountId ?? ctx.accountId;
  const sender = r?.senderId ?? ctx.senderId;
  const message = r?.sourceMessageId ?? (prompt ? event.currentUserMessageId ?? ctx.runId : undefined);
  if (channel !== "qqbot" || ![ctx.sessionKey, account, sender, message].every(validId) ||
      (!prompt && !r) || (r?.trigger ?? ctx.trigger ?? "user") !== "user" ||
      (ctx.channel && ctx.channel !== channel) || (ctx.messageProvider && ctx.messageProvider !== channel) ||
      (ctx.accountId && ctx.accountId !== account) ||
      (ctx.senderId && ctx.senderId !== sender) || (event.sessionKey && event.sessionKey !== ctx.sessionKey) ||
      (prompt && r && event.currentUserMessageId && event.currentUserMessageId !== message) ||
      (prompt && !r && ctx.inputProvenance?.kind && ctx.inputProvenance.kind !== "external_user")) return;
  return { session: ctx.sessionKey, account, sender, message };
}

const receiptKey = p => JSON.stringify([p.session, p.account, p.sender, p.message]);
const watchTarget = (p, source) => ({
  key: JSON.stringify([p.session, p.account, p.sender, p.message, source.kind, source.value]), source,
});
const callKey = (session, id) => JSON.stringify([session, id]);
const toolMatches = name => typeof name === "string" &&
  /^(?:(?:mcp__openclaw__|openclaw__|openclaw_direct__))?hoshino_watch_video$/u.test(name);

function choices(sources) {
  return sources.map(({ kind, value, readable }, index) => {
    if (!readable) return undefined;
    const label = kind === "file" ? "附件" : new URL(value).hostname;
    return `${index + 1}（${label}）`;
  }).filter(Boolean).join("、");
}

export function createBindings({ now = Date.now, resolveOrigin } = {}) {
  const receipts = new Map(), calls = new Map();
  function remember(map, key, record) {
    if (map.size >= 1024 && !map.has(key)) map.delete(map.keys().next().value);
    map.set(key, { ...record, at: now() });
  }
  function recent(map, key) {
    const record = map.get(key);
    if (record && now() - record.at < ttl) return record;
    map.delete(key);
  }

  function receive(event, ctx) {
    const p = { session: ctx.sessionKey, account: ctx.accountId, sender: event.senderId, message: event.messageId };
    if (ctx.channelId !== "qqbot" || !Object.values(p).every(validId) ||
        (event.sessionKey && event.sessionKey !== p.session) || (ctx.senderId && ctx.senderId !== p.sender) ||
        (ctx.messageId && ctx.messageId !== p.message) ||
        (event.metadata?.originatingTo && ctx.conversationId && event.metadata.originatingTo !== ctx.conversationId)) return [];
    const key = receiptKey(p);
    const prior = recent(receipts, key);
    const ready = event.mediaStagingPending !== true && event.metadata?.mediaStagingPending !== true;
    const media = ready && Array.isArray(event.media) ? event.media.filter(item =>
      item && (!item.messageId || item.messageId === p.message)) : [];
    const mime = item => item.contentType ?? item.mimeType ?? item.type ?? (item.kind === "video" ? "video/*" : "");
    const files = media.filter(item => videoAttachment(item.path, mime(item))).map(item => item.path);
    const links = linksIn(event.content);
    const automatic = [
      ...media.filter(item => videoAttachment(item.path, mime(item), false)).map(item => ({ kind: "file", value: item.path })),
      ...(prior?.links ?? links).map(value => ({ kind: "url", value })),
    ].map(source => watchTarget(p, source));
    if ((!prior && (files.length || links.length)) || (prior && !prior.files.length && files.length)) {
      remember(receipts, key, { files, links: prior?.links ?? links, automatic });
    }
    return recent(receipts, key)?.automatic ?? [];
  }

  function sourcesFor(event, ctx, prompt = false) {
    const p = principal(event, ctx, prompt);
    if (!p) return [];
    let origin = p;
    let receipt = recent(receipts, receiptKey(origin));
    // QQ passes the native inbound message ID as runId. A harness can expose
    // a different admission ID as currentUserMessageId.
    if (!receipt && prompt && !ctx.requester && validId(ctx.runId) && ctx.runId !== p.message) {
      origin = { ...p, message: ctx.runId };
      receipt = recent(receipts, receiptKey(origin));
    }
    if (!receipt && resolveOrigin && ctx.requester) {
      const raw = resolveOrigin(event, ctx);
      if (raw?.sessionKey === p.session && raw.accountId === p.account && validId(raw.rawSourceId)) {
        origin = { ...p, message: raw.rawSourceId };
        receipt = recent(receipts, receiptKey(origin));
      }
    }
    const readAssets = Array.isArray(ctx.requester?.readAssets) ? ctx.requester.readAssets : undefined;
    const paths = receipt?.files?.length ? receipt.files : (readAssets || []).filter(path => videoAttachment(path));
    const files = [...new Set(paths)].map(value => ({ kind: "file", value, readable: !readAssets || readAssets.includes(value) }));
    const links = (receipt?.links || []).map(value => ({ kind: "url", value, readable: true }));
    // An attachment supplied only at tool time must not shift a URL already numbered in the prompt.
    const ordered = receipt?.files?.length ? [...files, ...links] : [...links, ...files];
    return ordered.map(source => ({ ...source, target: watchTarget(origin, { kind: source.kind, value: source.value }) }));
  }

  function hint(event, ctx) {
    const sources = sourcesFor(event, ctx, true);
    const available = choices(sources);
    if (!available) return;
    return { appendContext: `本条 QQ 消息的视频来源为 ${available}。直接调用 hoshino_watch_video 查看实际画面。单发视频或链接也触发，无需 @ 或提问。工具提示后台处理中时，本轮可继续其他话题，有实际画面后再解读视频。` };
  }

  function dispatchTargets(event, ctx) {
    const p = { session: ctx.sessionKey, account: ctx.accountId, sender: ctx.senderId, message: ctx.messageId };
    if (ctx.channelId !== "qqbot" || !Object.values(p).every(validId) ||
        event.messageId !== p.message || event.senderId !== p.sender || event.sessionKey !== p.session) return [];
    return recent(receipts, receiptKey(p))?.automatic ?? [];
  }

  function bind(event, ctx) {
    if (!toolMatches(event.toolName)) return;
    try {
      const params = validateOptions(event.params);
      const p = principal(event, ctx);
      const run = ctx.runId || event.runId, id = event.toolCallId || ctx.toolCallId;
      if (!p || !validId(run) || !validId(id) ||
          (event.runId && ctx.runId && event.runId !== ctx.runId) ||
          (event.toolCallId && ctx.toolCallId && event.toolCallId !== ctx.toolCallId)) throw new Error(bindingError);
      const sources = sourcesFor(event, ctx);
      if (!sources.some(source => source.readable)) throw new Error(choiceError);
      if (!params.sourceIndex && sources.length > 1) throw new Error(`请指定本条消息中可读取的视频序号 ${choices(sources)}。`);
      const selected = sources[(params.sourceIndex ?? 1) - 1];
      if (!selected?.readable) throw new Error(`本条消息可读取的视频序号为 ${choices(sources)}。`);
      const key = callKey(p.session, id);
      if (recent(calls, key)) throw new Error("本次视频工具调用已绑定，请重新调用。");
      remember(calls, key, { p, run, target: selected.target, params });
    } catch (err) { return { block: true, blockReason: err.message }; }
  }

  function take(callId, args, ctx) {
    const key = callKey(ctx.sessionKey, callId);
    const record = recent(calls, key);
    if (!record) throw new Error(bindingError);
    const { p, run } = record;
    const r = ctx.requester;
    if ((ctx.runId && ctx.runId !== run) || (ctx.agentAccountId && ctx.agentAccountId !== p.account) ||
        (ctx.requesterSenderId && ctx.requesterSenderId !== p.sender) ||
        (ctx.deliveryContext?.accountId && ctx.deliveryContext.accountId !== p.account) ||
        (ctx.deliveryContext?.channel && ctx.deliveryContext.channel !== "qqbot") ||
        (r && (r.channel !== "qqbot" || r.accountId !== p.account || r.senderId !== p.sender ||
          r.sourceMessageId !== p.message || (r.trigger && r.trigger !== "user") ||
          (record.target.source.kind === "file" && Array.isArray(r.readAssets) && !r.readAssets.includes(record.target.source.value))))) {
      throw new Error(bindingError);
    }
    calls.delete(key);
    const supplied = validateOptions(args);
    if (["sourceIndex", "start", "end", "frames"].some(field => supplied[field] !== record.params[field])) {
      throw new Error("视频调用参数已变化，请重新选择。");
    }
    const { sourceIndex, ...options } = supplied;
    return { target: record.target, options };
  }

  function clear(event, ctx) {
    if (!toolMatches(event.toolName)) return;
    const key = callKey(ctx.sessionKey, event.toolCallId || ctx.toolCallId);
    const record = calls.get(key);
    if (record && record.run === (ctx.runId || event.runId)) calls.delete(key);
  }
  return { receive, hint, bind, take, clear, dispatchTargets };
}
