import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import platformList from "./scripts/platforms.json" with { type: "json" };

const platforms = platformList.platforms.map(({ id, hosts, path_pattern }) => ({
  id, hosts, path: new RegExp(`^(?:${path_pattern})$`, "u"),
}));
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 1024;
const hexId = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu;
const sameId = (a, b) => a === b || (typeof a === "string" && typeof b === "string" &&
  hexId.test(a) && hexId.test(b) && a.toLowerCase() === b.toLowerCase());
const videoExt = /\.(?:mp4|mkv|webm|mov|m4v|avi|ts|mts|m2ts|flv|wmv|mpeg|mpg|3gp|ogv)$/iu;
const genericExt = /\.(?:bin|dat|file)$/iu;
const ttl = 30 * 60_000;
const choiceError = "当前 QQ 消息里没有可读取的视频附件或受支持的视频链接。";
const bindingError = "视频工具未能绑定当前 QQ 消息，尚未开始读取视频。";

// The observation hook carries the channel-qualified route. A claiming hook
// can carry the same conversation with its channel prefix removed.
export function qqGroupConversation(value) {
  return typeof value === "string" ? /^(?:qqbot:)?(group:[A-Za-z0-9_-]{6,80})$/u.exec(value)?.[1] : undefined;
}

function matchesInboundRoute(event, ctx) {
  if (event.channel !== undefined && event.channel !== "qqbot" ||
      event.metadata?.originatingChannel !== undefined && event.metadata.originatingChannel !== "qqbot" ||
      event.accountId !== undefined && event.accountId !== ctx.accountId ||
      ctx.trigger !== undefined && ctx.trigger !== "user") return false;
  const routes = [ctx.conversationId, event.conversationId, event.metadata?.originatingTo].filter(value => value !== undefined);
  if (!routes.length) return true;
  if (!routes.every(validId)) return false;
  const group = qqGroupConversation(routes[0]);
  if (!routes.every(value => group ? qqGroupConversation(value) === group : value === routes[0])) return false;
  const groupSession = /^agent:[a-z0-9_-]+:qqbot:(group:[a-z0-9_-]+)$/iu.exec(ctx.sessionKey)?.[1];
  return !groupSession || (group ?? routes[0]).toLowerCase() === groupSession.toLowerCase();
}

function videoAttachment(path, mime = "", allowUnknown = true) {
  if (typeof path !== "string" || path.length > 4096 || /[\x00-\x1f]/u.test(path) ||
      !((posix.isAbsolute(path) && !path.startsWith("//")) || /^[A-Za-z]:[\\/]/u.test(path))) return false;
  const type = String(mime || "").toLowerCase().split(";")[0];
  if (type.startsWith("video/")) return true;
  if (type.includes("/") && type !== "application/octet-stream" && type !== "binary/octet-stream") return false;
  const name = win32.basename(path);
  return videoExt.test(name) || (allowUnknown && (genericExt.test(name) || !win32.extname(name)));
}

function supportedVideoLink(raw, platform) {
  if (typeof raw !== "string" || raw.length > 4096 || /\s/u.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return;
    if (url.pathname === "/watch" && !/^[A-Za-z0-9_-]{11}$/u.test(url.searchParams.get("v") ?? "")) return;
    if (platforms.some(rule => (!platform || rule.id === platform) &&
        rule.hosts.includes(url.hostname) && rule.path.test(url.pathname))) return url.href;
  } catch { /* A partial or unsupported link offers no usable source. */ }
}

function linksIn(text) {
  if (typeof text !== "string") return [];
  const matches = text.match(/https?:\/\/[^\s<>"'`\u2e80-\u9fff\uf900-\ufaff【】《》“”‘’（）。，、！？；：]+/giu) || [];
  const links = [];
  for (const raw of matches) {
    const url = supportedVideoLink(raw.replace(/[)\],.!?;]+$/u, ""));
    if (url) links.push(url);
  }
  return [...new Set(links)];
}

function sameBilibiliVideo(value, card) {
  const url = new URL(value);
  const host = ["bilibili.com", "m.bilibili.com"].includes(url.hostname) ? "www.bilibili.com" : url.hostname;
  return host === card.hostname && url.pathname.replace(/\/$/u, "") === card.pathname &&
    (url.searchParams.get("p") ?? "1") === (card.searchParams.get("p") ?? "1");
}

export function validateOptions(params = {}, { allowLink = false } = {}) {
  const fields = allowLink ? ["sourceIndex", "start", "end", "frames", "url"] : ["sourceIndex", "start", "end", "frames"];
  if (!params || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some(key => !fields.includes(key))) {
    throw new Error("请用本条消息的视频序号选择来源。");
  }
  const { sourceIndex, start, end, frames, url } = params;
  const link = url === undefined ? undefined : supportedVideoLink(url);
  if (url !== undefined && !link) throw new Error("请使用本条 QQ 消息中的受支持视频链接。");
  if (sourceIndex !== undefined && (!Number.isSafeInteger(sourceIndex) || sourceIndex < 1)) {
    throw new Error("视频序号从 1 开始。");
  }
  if ([start, end].some(value => value !== undefined && (!Number.isFinite(value) || value < 0)) ||
      (end !== undefined && end <= (start ?? 0))) throw new Error("请提供有效的起止秒数，结束时间须晚于开始时间。");
  if (frames !== undefined && (!Number.isInteger(frames) || frames < 2 || frames > 32)) {
    throw new Error("抽帧数量须为 2 到 32 的整数。");
  }
  return link === undefined ? { ...params } : { ...params, url: link };
}

function principal(event, ctx, prompt, messageForRun) {
  const r = ctx.requester;
  // Agent hooks can use channelId for the raw conversation ID.
  const hookChannel = ctx.channel ?? ctx.messageProvider;
  const channel = r?.channel ?? hookChannel ?? (prompt ? ctx.channelId : undefined);
  const account = r?.accountId ?? ctx.accountId;
  const sender = r?.senderId ?? ctx.senderId;
  const run = ctx.runId ?? event.runId;
  const message = r?.sourceMessageId ??
    (prompt ? messageForRun(ctx.sessionKey, account, sender, event.currentUserMessageId) : undefined) ??
    (prompt ? event.currentUserMessageId : undefined) ??
    messageForRun(ctx.sessionKey, account, sender, run);
  if (channel !== "qqbot" || ![ctx.sessionKey, account, sender, message].every(validId) ||
      (!prompt && !r) || (r?.trigger && r.trigger !== "user") || (ctx.trigger && ctx.trigger !== "user") ||
      (ctx.channel && ctx.channel !== channel) || (ctx.messageProvider && ctx.messageProvider !== channel) ||
      (ctx.accountId && ctx.accountId !== account) ||
      (ctx.senderId && !sameId(ctx.senderId, sender)) || (event.sessionKey && event.sessionKey !== ctx.sessionKey) ||
      (prompt && r?.sourceMessageId && event.currentUserMessageId && event.currentUserMessageId !== message) ||
      (prompt && !r && ctx.inputProvenance?.kind && ctx.inputProvenance.kind !== "external_user")) return;
  return { session: ctx.sessionKey, account, sender, message };
}

const receiptKey = p => JSON.stringify([p.session, p.account, p.sender, p.message]);
const watchTarget = (p, source) => ({
  key: JSON.stringify([p.session, p.account, p.sender, p.message, source.kind, source.value]), source,
});
const callKey = (session, id) => JSON.stringify([session, id]);
const toolMatches = name => typeof name === "string" &&
  /^(?:mcp__openclaw__|openclaw__|openclaw_direct__|openclaw)?hoshino_watch_video$/u.test(name);

function privateAgent(session, account, sender) {
  if (session === "agent:main:main") return "main";
  const direct = /^agent:([a-z0-9_-]+):qqbot:(?:([a-z0-9_-]+):)?(?:direct|c2c):([a-z0-9_-]+)$/iu.exec(session);
  if (direct && (!direct[2] || direct[2] === account) && sameId(direct[3], sender)) return direct[1];
}

function sameSession(session, origin) {
  if (session === origin.session) return true;
  const agent = privateAgent(origin.session, origin.account, origin.sender);
  return !!agent && agent === privateAgent(session, origin.account, origin.sender);
}

const privateFollowupTtl = 5 * 60_000;

function privatePeer(value) {
  return typeof value === "string" && /^(?:qqbot:)?(?:c2c|direct|dm|user):([a-z0-9_-]+)$/iu.exec(value)?.[1];
}

function privateScope(p) {
  const agent = privateAgent(p.session, p.account, p.sender);
  const sender = hexId.test(p.sender) ? p.sender.toLowerCase() : p.sender;
  return agent && JSON.stringify([agent, p.account, sender]);
}

function explicitVideoFollowup(text) {
  if (typeof text !== "string" || text.length > 80) return false;
  const request = text.trim().replace(/[\s。！？!?]+$/u, "").replace(/[ \t]+/g, "");
  const action = /^(?:请帮我|麻烦你|请你|请|麻烦|帮我|你)?(看看|看一下|看下|分析一下|分析|解读一下|解读)/u.exec(request);
  if (!action) return false;
  const object = request.slice(action[0].length);
  if (!object) return action[1].startsWith("看");
  return /^(?:(?:我)?(?:刚才|刚刚|刚)(?:分享|发)?的?|(?:刚才)?(?:这|那|上(?:一)?)(?:个|条))?(?:B站(?:的)?)?(?:视频(?:卡片)?|链接)$/iu.test(object);
}

function choices(sources) {
  return sources.map(({ kind, value, readable }, index) => {
    if (!readable) return undefined;
    const label = kind === "file" ? "附件" : new URL(value).hostname;
    return `${index + 1}（${label}）`;
  }).filter(Boolean).join("、");
}

export function createBindings({ now = Date.now, resolveOrigin } = {}) {
  const receipts = new Map(), calls = new Map(), runs = new Map(), admissions = new Map();
  const privateLast = new Map(), privateObserved = new Map(), privateAsks = new Map();
  function remember(map, key, record) {
    if (map.size >= 1024 && !map.has(key)) map.delete(map.keys().next().value);
    map.set(key, { ...record, at: now() });
  }
  function recent(map, key) {
    const record = map.get(key);
    if (record && now() - record.at < ttl) return record;
    map.delete(key);
  }

  function privateRunKey(agent, account, sender, runId) {
    return JSON.stringify(["private", agent, account, hexId.test(sender) ? sender.toLowerCase() : sender, runId]);
  }

  function bindRun(p, runId) {
    if (!validId(runId)) return;
    const key = JSON.stringify([p.session, p.account, p.sender, runId]);
    const prior = recent(runs, key);
    // A coalesced run may contain multiple inbound messages. Only an explicit
    // host-provided source message can select between those receipts.
    remember(runs, key, { message: prior && prior.message !== p.message ? null : p.message });
    const agent = privateAgent(p.session, p.account, p.sender);
    if (agent) {
      const alias = privateRunKey(agent, p.account, p.sender, runId);
      const aliasPrior = recent(runs, alias);
      remember(runs, alias, {
        message: aliasPrior && aliasPrior.message !== p.message ? null : p.message,
      });
    }
  }

  function messageForRun(session, account, sender, runId) {
    if (!validId(runId)) return;
    const bound = recent(runs, JSON.stringify([session, account, sender, runId]));
    if (bound) return bound.message;
    const agent = privateAgent(session, account, sender);
    if (agent) {
      const alias = recent(runs, privateRunKey(agent, account, sender, runId));
      if (alias) return alias.message;
    }
    const admitted = recent(admissions, runId);
    if (admitted && admitted.account === account && sameId(admitted.sender, sender) &&
        sameSession(session, admitted)) return admitted.message;
    // Some QQ runtimes reuse the native message ID as their run ID.
    if (receiptFor({ session, account, sender, message: runId })) return runId;
  }

  function receiptFor(p) {
    const exact = recent(receipts, receiptKey(p));
    if (exact) return exact;
    if (!privateAgent(p.session, p.account, p.sender)) return;
    for (const [key, record] of receipts) {
      if (!record || record.account !== p.account || !sameId(record.sender, p.sender) ||
          record.message !== p.message || !sameSession(p.session, record)) continue;
      const matched = recent(receipts, key);
      if (matched) return matched;
    }
  }

  function observePrivate(event, ctx, p, links, cardLink) {
    const scope = privateScope(p);
    const destination = event.metadata?.originatingTo ?? ctx.conversationId;
    if (!scope || !sameId(privatePeer(destination), p.sender) ||
        !sameId(privatePeer(ctx.conversationId), p.sender) ||
        event.from !== destination || !Number.isSafeInteger(event.timestamp) || event.timestamp <= 0) return;
    const at = now();
    if (event.timestamp > at || at - event.timestamp >= privateFollowupTtl) return;
    const key = JSON.stringify([scope, p.message]);
    if (recent(privateObserved, key)) return;
    remember(privateObserved, key, {});

    const last = recent(privateLast, scope);
    if (last && event.timestamp < last.timestamp) {
      // A delayed input makes consecutive-message order uncertain until a fresh share.
      remember(privateLast, scope, { timestamp: last.timestamp, fence: {} });
      return;
    }
    const fence = last?.fence ?? {};
    const text = event.metadata?.qqCurrentUserText;
    const verifiedText = typeof text === "string" && text === event.content;
    const extraMedia = event.mediaStagingPending === true || event.metadata?.mediaStagingPending === true ||
      (Array.isArray(event.media) && event.media.length > 0);
    const quoted = Boolean(event.replyToIsQuote || event.metadata?.replyToIsQuote ||
      event.replyToBody || event.metadata?.replyToBody ||
      (event.replyToId && event.replyToId !== p.message) ||
      (event.metadata?.replyToId && event.metadata.replyToId !== p.message));
    if (verifiedText && !extraMedia && !quoted && !cardLink && !links.length &&
        explicitVideoFollowup(text) && last?.share && at - last.at < privateFollowupTtl &&
        event.timestamp - last.timestamp < privateFollowupTtl) {
      remember(privateAsks, key, { p, share: last.share, fence });
    }
    const share = !extraMedia && !quoted && links.length === 1 && (cardLink || verifiedText) ?
      { ...p, link: links[0] } : undefined;
    remember(privateLast, scope, { share, timestamp: event.timestamp, fence });
  }

  function askFor(p) {
    if (!p || !validId(p.message)) return;
    const scope = privateScope(p);
    if (!scope) return;
    const direct = recent(privateAsks, JSON.stringify([scope, p.message]));
    const admission = p.message.startsWith("channel-user:v1:") ? recent(admissions, p.message) : undefined;
    const ask = direct ?? (admission && admission.account === p.account && sameId(admission.sender, p.sender) &&
      sameSession(p.session, admission) ? recent(privateAsks, JSON.stringify([scope, admission.message])) : undefined);
    if (ask && now() - ask.at < privateFollowupTtl &&
        recent(privateLast, scope)?.fence === ask.fence) return ask;
  }

  function receive(event, ctx, observeMedia = true) {
    const p = { session: ctx.sessionKey, account: ctx.accountId, sender: event.senderId ?? ctx.senderId,
      message: event.messageId ?? ctx.messageId };
    if (ctx.channelId !== "qqbot" || !Object.values(p).every(validId) ||
        (event.sessionKey && event.sessionKey !== p.session) || (ctx.senderId && !sameId(ctx.senderId, p.sender)) ||
        (ctx.messageId && ctx.messageId !== p.message) || (event.runId && ctx.runId && event.runId !== ctx.runId) ||
        (event.metadata?.senderId !== undefined && !sameId(event.metadata.senderId, p.sender)) ||
        (event.metadata?.messageId !== undefined && event.metadata.messageId !== p.message) ||
        !matchesInboundRoute(event, ctx)) return [];
    bindRun(p, ctx.runId ?? event.runId);
    const destination = event.metadata?.originatingTo ?? ctx.conversationId;
    if (typeof destination === "string" && /^(?:qqbot:)?(?:c2c|direct|dm|user|group):[a-z0-9_-]+$/iu.test(destination)) {
      const digest = createHash("sha256")
        .update(JSON.stringify(["qqbot", p.account.toLowerCase(),
          destination.startsWith("qqbot:") ? destination : "qqbot:" + destination, p.message]))
        .digest("hex");
      remember(admissions, `channel-user:v1:${digest}`, {
        session: p.session, account: p.account, sender: p.sender, message: p.message,
      });
    }
    const key = receiptKey(p);
    const prior = recent(receipts, key);
    const ready = observeMedia && event.mediaStagingPending !== true && event.metadata?.mediaStagingPending !== true;
    const media = ready && Array.isArray(event.media) ? event.media.filter(item =>
      item && (!item.messageId || item.messageId === p.message)) : [];
    const mime = item => item.contentType ?? item.mimeType ?? item.type ?? (item.kind === "video" ? "video/*" : "");
    const files = [...new Set(media.filter(item => videoAttachment(item.path, mime(item))).map(item => item.path))];
    const shares = event.metadata?.qqMediaShareLinks;
    const cardLink = Array.isArray(shares) && shares.length === 1 && shares[0]?.provider === "bilibili"
      ? supportedVideoLink(shares[0].url, "bilibili") : undefined;
    const observedLinks = prior?.links ?? linksIn(event.content);
    // Canonicalize a rendered copy of the card URL without discarding other links in the current text.
    const card = cardLink && new URL(cardLink);
    const cardAliases = card ? new Map(prior?.cardAliases) : prior?.cardAliases;
    const links = card ? [...new Set([...observedLinks.map(value => {
      if (value === cardLink || !sameBilibiliVideo(value, card)) return value;
      cardAliases.set(value, cardLink);
      return cardLink;
    }), cardLink])] : observedLinks;
    const newCardLink = cardLink && (prior?.links.length !== links.length ||
      prior.links.some((value, index) => value !== links[index]));
    if ((!prior && (files.length || links.length)) || (prior && (!prior.files.length && files.length || newCardLink))) {
      const videoPaths = new Set(media.filter(item => videoAttachment(item.path, mime(item), false)).map(item => item.path));
      const observedFiles = prior?.files.length ? prior.automatic.filter(target => target.source.kind === "file") :
        [...videoPaths].map(value => watchTarget(p, { kind: "file", value }));
      const automatic = [...observedFiles, ...links.map(value => watchTarget(p, { kind: "url", value }))];
      remember(receipts, key, {
        session: p.session, account: p.account, sender: p.sender, message: p.message,
        files: prior?.files.length ? prior.files : files, links, automatic, cardAliases,
      });
    }
    if (observeMedia) observePrivate(event, ctx, p, links, cardLink);
    return recent(receipts, key)?.automatic ?? [];
  }

  function sourcesFor(event, ctx, prompt = false) {
    const p = principal(event, ctx, prompt, messageForRun);
    if (!p) return [];
    let origin = p;
    let receipt = receiptFor(origin);
    // QQ passes the native inbound message ID as runId. A harness can expose
    // a different admission ID as currentUserMessageId.
    if (!receipt && prompt && !ctx.requester?.sourceMessageId) {
      const message = messageForRun(p.session, p.account, p.sender, ctx.runId ?? event.runId);
      origin = { ...p, message };
      receipt = receiptFor(origin);
    }
    if (!receipt && resolveOrigin && ctx.requester) {
      const raw = resolveOrigin(event, ctx);
      if (raw?.sessionKey === p.session && raw.accountId === p.account && validId(raw.rawSourceId)) {
        origin = { ...p, message: raw.rawSourceId };
        receipt = receiptFor(origin);
      }
    }
    const ask = !receipt && (askFor(origin) ?? askFor(p));
    if (ask) {
      const previous = receiptFor(ask.share);
      if (!previous || !previous.links.includes(ask.share.link)) return [];
      if (prompt) bindRun(ask.p, ctx.runId ?? event.runId);
      const source = { kind: "url", value: ask.share.link };
      return [{ ...source, readable: true, origin: ask.share, target: watchTarget(ask.share, source),
        ask: ask.p }];
    }
    if (receipt) {
      const { session, account, sender, message } = receipt;
      origin = { session, account, sender, message };
    }
    if (receipt && prompt) bindRun(origin, ctx.runId ?? event.runId);
    const readAssets = Array.isArray(ctx.requester?.readAssets) ? ctx.requester.readAssets : undefined;
    const paths = receipt?.files?.length ? receipt.files : (readAssets || []).filter(path => videoAttachment(path));
    const files = [...new Set(paths)].map(value => ({ kind: "file", value, readable: !readAssets || readAssets.includes(value) }));
    const links = (receipt?.links || []).map(value => ({ kind: "url", value, readable: true }));
    // An attachment supplied only at tool time must not shift a URL already numbered in the prompt.
    const ordered = receipt?.files?.length ? [...files, ...links] : [...links, ...files];
    return ordered.map(source => ({ ...source, origin,
      target: watchTarget(origin, { kind: source.kind, value: source.value }) }));
  }

  function hint(event, ctx, { explicitOnly = false } = {}) {
    const sources = sourcesFor(event, ctx, true);
    const available = choices(sources);
    if (!available) return;
    if (sources[0].ask) return { appendContext: `用户明确要求查看其刚在本 QQ 私聊分享的视频。视频来源为 ${available}，调用 hoshino_watch_video，只有一个来源时传 {}。` };
    const instruction = explicitOnly ? "仅在用户明确要求查看视频时调用 hoshino_watch_video。" : "直接调用 hoshino_watch_video 查看实际画面。";
    const autoHint = explicitOnly ? "" : "单发视频或链接也触发，无需 @ 或提问。";
    return { appendContext: `本条 QQ 消息的视频来源为 ${available}。${instruction}只有一个来源时传 {}，多个来源时用 sourceIndex。${autoHint}工具提示后台处理中时，本轮可继续其他话题，有实际画面后再解读视频。` };
  }

  function dispatchTargets(event, ctx) {
    if (event.messageId !== ctx.messageId || !sameId(event.senderId, ctx.senderId) ||
        event.sessionKey !== undefined && event.sessionKey !== ctx.sessionKey) return [];
    // Observers are fire-and-forget. The claiming hook also receives the
    // current message's content, while only the observer supplies staged media.
    return receive(event, ctx, false);
  }

  function bind(event, ctx) {
    if (!toolMatches(event.toolName)) return;
    try {
      const params = validateOptions(event.params, { allowLink: true });
      const p = principal(event, ctx, false, messageForRun);
      const run = ctx.runId || event.runId, id = event.toolCallId || ctx.toolCallId;
      if (!p || !validId(run) || !validId(id) ||
          (event.runId && ctx.runId && event.runId !== ctx.runId) ||
          (event.toolCallId && ctx.toolCallId && event.toolCallId !== ctx.toolCallId)) throw new Error(bindingError);
      const sources = sourcesFor(event, ctx);
      if (!sources.some(source => source.readable)) throw new Error(choiceError);
      // Accept only a preview seen on this receipt. The target always uses the bound card link.
      const alias = params.url && receiptFor(sources[0].origin)?.cardAliases?.get(params.url);
      const index = params.url ? sources.findIndex(source => source.kind === "url" && source.value === (alias ?? params.url)) : -1;
      if (params.url && (index < 0 || params.sourceIndex !== undefined && params.sourceIndex !== index + 1)) {
        throw new Error("视频链接必须与本条 QQ 消息中选定的来源一致。");
      }
      if (!params.sourceIndex && index < 0 && sources.length > 1) throw new Error(`请指定本条消息中可读取的视频序号 ${choices(sources)}。`);
      const selected = sources[index >= 0 ? index : (params.sourceIndex ?? 1) - 1];
      if (!selected?.readable) throw new Error(`本条消息可读取的视频序号为 ${choices(sources)}。`);
      const key = callKey(p.session, id);
      const record = { p, run, id, sessionId: ctx.sessionId, origin: selected.origin,
        target: selected.target, ask: selected.ask, params,
        requesterTarget: ctx.requester.target, targetId: ctx.requester.targetId,
        deliveryTo: ctx.deliveryContext?.to, deliveryChannel: ctx.deliveryContext?.channel,
        deliveryAccount: ctx.deliveryContext?.accountId };
      const pending = recent(calls, key);
      if (pending) {
        // Revalidate the source above, then reuse only the exact pending invocation.
        // A replay must never replace a selection or extend its lifetime.
        if (pending.ask === record.ask && isDeepStrictEqual(pending, { ...record, at: pending.at })) return;
        throw new Error("本次视频工具调用已绑定，请重新调用。");
      }
      remember(calls, key, record);
    } catch (err) { return { block: true, blockReason: err.message }; }
  }

  function matchesExecution(ctx, record) {
    const { p, run, sessionId, origin } = record;
    const r = ctx.requester;
    const delivery = ctx.deliveryContext;
    if (record.ask) {
      const current = { session: ctx.sessionKey, account: p.account, sender: p.sender,
        message: r?.sourceMessageId ?? messageForRun(ctx.sessionKey, p.account, p.sender, ctx.runId) ?? p.message };
      if (askFor(current)?.p !== record.ask || ctx.runId !== run ||
          (delivery?.to && !sameId(privatePeer(delivery.to), p.sender))) return false;
    }
    if (!sameSession(ctx.sessionKey, p) ||
        (ctx.sessionId && sessionId && ctx.sessionId !== sessionId) ||
        (ctx.inputProvenance?.kind && ctx.inputProvenance.kind !== "external_user") ||
        (ctx.messageChannel && ctx.messageChannel !== "qqbot") ||
        (ctx.agentAccountId && ctx.agentAccountId !== p.account) ||
        (ctx.requesterSenderId && !sameId(ctx.requesterSenderId, p.sender)) ||
        (delivery?.accountId && delivery.accountId !== p.account) ||
        (delivery?.channel && delivery.channel !== "qqbot") ||
        (r && (r.channel !== "qqbot" || r.accountId !== p.account || !sameId(r.senderId, p.sender) ||
          (r.sourceMessageId && r.sourceMessageId !== p.message && r.sourceMessageId !== origin.message) ||
          (r.trigger && r.trigger !== "user") ||
          (record.target.source.kind === "file" && Array.isArray(r.readAssets) &&
            !r.readAssets.includes(record.target.source.value))))) return false;
    if (ctx.sessionKey === p.session && (!ctx.runId || ctx.runId === run)) return true;
    // Direct-chat hooks and factories can use different session aliases. A
    // matching call ID alone does not establish the execution's provenance.
    if (!privateAgent(ctx.sessionKey, p.account, p.sender) ||
        (ctx.messageChannel ?? delivery?.channel ?? r?.channel) !== "qqbot" ||
        (ctx.agentAccountId ?? delivery?.accountId ?? r?.accountId) !== p.account ||
        !sameId(ctx.requesterSenderId ?? r?.senderId, p.sender) || !validId(ctx.runId)) return false;
    if (delivery?.to) {
      const target = /^(?:qqbot:)?(?:c2c|direct|dm|user):([a-z0-9_-]+)$/iu.exec(delivery.to);
      if (!sameId(target?.[1] ?? delivery.to, p.sender)) return false;
    }
    return ctx.runId === run || (receiptFor(origin) &&
      messageForRun(ctx.sessionKey, p.account, p.sender, ctx.runId) === origin.message);
  }

  function take(callId, args, ctx) {
    let key = callKey(ctx.sessionKey, callId);
    let record = recent(calls, key);
    if (!record) {
      for (const [candidateKey, candidate] of calls) {
        if (candidate.id !== callId || !recent(calls, candidateKey) || !matchesExecution(ctx, candidate)) continue;
        if (record) throw new Error(bindingError);
        record = candidate;
        key = candidateKey;
      }
    }
    if (!record || !matchesExecution(ctx, record)) throw new Error(bindingError);
    calls.delete(key);
    const supplied = validateOptions(args, { allowLink: true });
    if (["sourceIndex", "start", "end", "frames", "url"].some(field => supplied[field] !== record.params[field])) {
      throw new Error("视频调用参数已变化，请重新选择。");
    }
    const { sourceIndex, url, ...options } = supplied;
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
