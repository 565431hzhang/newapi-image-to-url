// Conversation log: keeps each request and its reply. The gateway does as
// little as it can: a short preview goes into the usage log as a notice, and
// the whole record goes out off the request path, as it is, to the convlog
// Worker, which stores it in Cloudflare D1 and serves a viewer.
export const meta = {
  apiVersion: 1,
  key: "conversation-log",
  name: { en: "Conversation log", zh: "对话记录" },
  description: {
    en: "Shows a preview of each question and answer in the usage log and keeps the full conversation in Cloudflare D1",
    zh: "在使用日志里显示每次提问和回答的预览，完整对话存到 Cloudflare D1，可在网页里查看",
  },
  version: "1.2.0",
  author: { name: "565431hzhang" },
  configSchema: {
    type: "object",
    required: ["endpoint", "token"],
    properties: {
      endpoint: {
        type: "string",
        format: "url",
        title: { en: "Worker address", zh: "Worker 地址" },
        description: { en: "The convlog Worker, without a path", zh: "convlog Worker 的地址，不带路径" },
        examples: ["https://convlog.example.workers.dev"],
      },
      token: {
        type: "string",
        format: "password",
        title: { en: "Upload token", zh: "上传令牌" },
        description: { en: "INGEST_TOKEN of the Worker", zh: "Worker 的 INGEST_TOKEN" },
        minLength: 8,
        maxLength: 256,
      },
      keepDays: {
        type: "integer",
        title: { en: "Keep for", zh: "保留天数" },
        description: { en: "Records older than this are deleted; with no limit only the size cap applies. Takes effect with the next request", zh: "超过这个天数的记录自动删除；选「不限」时只按最大占用清理。下一次请求时生效" },
        enum: [7, 14, 21, 28, 0],
        enumTitles: [
          { en: "7 days", zh: "7 天" },
          { en: "14 days", zh: "14 天" },
          { en: "21 days", zh: "21 天" },
          { en: "28 days", zh: "28 天" },
          { en: "No limit", zh: "不限" },
        ],
        default: 14,
      },
      maxSize: {
        type: "integer",
        title: { en: "Maximum size", zh: "最大占用" },
        description: {
          en: "Oldest records are deleted past this size",
          zh: "超过后从最旧的记录开始删",
        },
        enum: [256, 512, 1024, 2048],
        enumTitles: [
          { en: "256 MB", zh: "256 MB" },
          { en: "512 MB", zh: "512 MB" },
          { en: "1 GB", zh: "1 GB" },
          { en: "2 GB", zh: "2 GB" },
        ],
        default: 1024,
      },
      saveImages: {
        type: "boolean",
        title: { en: "Save images and files", zh: "保存图片和文件" },
        description: {
          en: "Uploads the images and files (PDF, audio...) of the newest user turn while the request is sent, so the viewer can show or download them. Up to 4 per request; a big file delays the request by its upload time",
          zh: "发送请求时上传本轮新发的图片和文件（PDF、音频等），查看页才能显示或下载。每次请求最多 4 个；大文件会让请求多等它的上传时间",
        },
        default: true,
      },
      fileMaxMB: {
        type: "integer",
        title: { en: "Largest file to save (MB)", zh: "单个文件上限（MB）" },
        description: { en: "Larger files are not saved", zh: "超过的文件不保存" },
        minimum: 1,
        maximum: 30,
        default: 30,
        visibleWhen: { saveImages: true },
      },
      preview: {
        type: "boolean",
        title: { en: "Preview in usage log", zh: "日志里显示预览" },
        description: {
          en: "Shows the record ID with the start of the question and the answer in the usage log details",
          zh: "在使用日志详情里显示记录号，以及提问和回答的开头",
        },
        default: true,
      },
    },
  },
  samples: [
    {
      name: { en: "A question", zh: "一个问题" },
      lang: "zh",
      format: "openai",
      body: { model: "gpt-4o-mini", messages: [{ role: "user", content: "用一句话介绍一下你自己。" }] },
      reply: "我是一个大语言模型助手，可以回答问题、写作和编程。",
    },
  ],
};

const NOTICE_MAX = 200;
const ID_RE = /记录 (\d{8}-\d{6}-[0-9a-f]{12})/;

function pad(n) {
  return (n < 10 ? "0" : "") + n;
}

// Record IDs carry their time in UTC+8, so they sort by time.
function newId(ms) {
  const d = new Date(ms + 8 * 3600000);
  const date = d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
  const time = pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds());
  return date + "-" + time + "-" + utils.uuid().replace(/-/g, "").slice(0, 12);
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    if (typeof part === "string") return part;
    if (part && typeof part.text === "string" && (!part.type || /text/.test(part.type))) return part.text;
  }
  return "";
}

// The last thing the user said, read without walking the whole body.
function lastUserText(body) {
  if (!body || typeof body !== "object") return "";
  const lists = [body.messages, Array.isArray(body.input) ? body.input : null, body.contents];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (!item || item.role !== "user") continue;
      const text = textOf(item.content !== undefined ? item.content : item.parts);
      if (text) return text;
    }
  }
  if (typeof body.input === "string") return body.input;
  if (typeof body.prompt === "string") return body.prompt;
  return "";
}

function isReply(item) {
  return !!item && (item.role === "assistant" || item.role === "model" || item.type === "function_call" || item.type === "reasoning" || item.type === "custom_tool_call" || item.type === "mcp_call");
}

// A conversation is a chain: a request continues an earlier one when its
// history (system and developer prompts left out, since clients put the time
// in them) starts with that request's whole history. hall hashes the whole
// history; prev lists the hashes of the prefixes that end where a reply
// begins, newest first, which is where an earlier request could have ended.
function historyHashes(body, tokenId) {
  let list = null;
  if (body && typeof body === "object") {
    for (const key of ["messages", "input", "contents"]) if (Array.isArray(body[key])) { list = body[key]; break; }
  }
  if (!list) return { hall: "", prev: [] };
  const items = list.filter((item) => !(item && (item.role === "system" || item.role === "developer")));
  let h = String(utils.sha256("t" + tokenId));
  const prev = [];
  for (let i = 0; i < items.length; i++) {
    if (i > 0 && isReply(items[i]) && !isReply(items[i - 1])) prev.push(h.slice(0, 24));
    h = String(utils.sha256(h + String(utils.sha256(JSON.stringify(items[i])))));
  }
  return { hall: h.slice(0, 24), prev: prev.reverse().slice(0, 8) };
}

// The first thing the user said: the same in every turn of a conversation,
// so it names the conversation even when the client changes its cache key.
function firstUser(body) {
  if (!body || typeof body !== "object") return null;
  for (const key of ["messages", "input", "contents"]) {
    const list = body[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) if (item && item.role === "user") return item;
  }
  if (typeof body.input === "string") return { content: body.input };
  return null;
}

function oneLine(text, max) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

function notice(text) {
  const t = oneLine(text, NOTICE_MAX);
  return { zh: t, en: t };
}

export function validateConfig(config) {
  if (!config.endpoint) throw new Error("Worker address is required");
}

const FILE_FETCHES = 4;

// The index of the last assistant turn in the body's conversation list, so
// only files after it, which earlier records do not hold yet, go up.
function newTurnStart(body) {
  for (const key of ["messages", "input", "contents"]) {
    const list = body && body[key];
    if (!Array.isArray(list)) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (item && (item.role === "assistant" || item.role === "model" || item.type === "function_call" || item.type === "reasoning")) return { key: key, index: i };
    }
    return { key: key, index: -1 };
  }
  return { key: "", index: -1 };
}

// The host streams each "[media:N]" string of a fetch body as that file's
// data URL, so the gateway never copies the file in JavaScript. Smaller files
// go first so the hook's time budget covers as many as it can.
function uploadFiles(ctx, body) {
  const start = newTurnStart(body);
  const max = Math.min(30, Math.max(1, Number(ctx.config.fileMaxMB) || 30)) * 1024 * 1024;
  const files = [];
  for (const file of utils.attachments()) {
    if (!file.ref || !file.size || file.size > max) continue;
    const seg = String(file.path || "").split("/");
    if (start.key && (seg[1] !== start.key || Number(seg[2]) <= start.index)) continue;
    files.push(file);
  }
  files.sort((a, b) => a.size - b.size);
  const base = String(ctx.config.endpoint).replace(/\/+$/, "") + "/file?k=b";
  for (const file of files.slice(0, FILE_FETCHES)) {
    try {
      utils.fetch({
        url: base + file.size,
        method: "POST",
        headers: { Authorization: "Bearer " + ctx.config.token, "Content-Type": "application/json" },
        body: JSON.stringify({ d: file.ref }),
      });
    } catch (e) {}
  }
}

export function ingress(ctx, req) {
  const id = newId(utils.unixNow() * 1000);
  if (ctx.config.saveImages !== false && req.form !== true) {
    try { uploadFiles(ctx, req.body); } catch (e) {}
  }
  if (ctx.config.preview === false) return { action: "continue", notice: { zh: "记录 " + id, en: "记录 " + id } };
  const head = "记录 " + id + "｜问：";
  return { action: "continue", notice: notice(head + oneLine(lastUserText(req.body), NOTICE_MAX - head.length)) };
}

// The answer's start: the hook waits until the first output has enough text,
// leaves its notice, and then lets the rest of the answer through untouched.
export function reply(ctx, res) {
  if (ctx.config.preview === false) return { action: "pass" };
  const out = res.outputs[0];
  if (!out) return { action: "pass" };
  if (out.offset > 0 && out.offset + out.text.length > 150) return { action: "pass" };
  if (out.offset + out.text.length < 150 && !out.final) return { action: "continue" };
  return { action: "continue", notice: notice("答：" + out.text) };
}

// A fetch body is at most 1 MiB; this many UTF-16 units stay under it even
// when every one is a three-byte character.
const CHUNK = 340000;
const MAX_PARTS = 4;

export function report(ctx, record) {
  const config = ctx.config;
  const found = JSON.stringify(record.requestPlugins || []).match(ID_RE);
  const id = found ? found[1] : newId(record.startedAt || utils.unixNow() * 1000);
  const body = record.request ? record.request.body : null;
  const first = firstUser(body);
  const hashes = historyHashes(body, record.token ? record.token.id : "");
  const meta = {
    id: id,
    hall: hashes.hall,
    prev: hashes.prev,
    title: oneLine(textOf(first && (first.content !== undefined ? first.content : first.parts)), 80),
    last: oneLine(lastUserText(body), 80),
    requestId: record.requestId,
    model: ctx.model,
    upstreamModel: ctx.upstreamModel,
    channel: ctx.channel,
    group: ctx.group,
    path: ctx.path,
    format: ctx.format,
    token: record.token,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    firstResponseMs: record.firstResponseMs,
    usage: record.usage,
    cost: record.cost,
    status: record.response ? record.response.status : record.error ? record.error.status : 0,
  };
  const media = record.request && record.request.media ? record.request.media.map((m) => ({ index: m.index, path: m.path, mime: m.mimeType, k: "b" + m.bytes })) : [];
  const payload = JSON.stringify({ meta: meta, request: body, media: media, response: record.response, error: record.error, task: record.task });
  const parts = Math.min(MAX_PARTS, Math.ceil(payload.length / CHUNK) || 1);
  const base = String(config.endpoint).replace(/\/+$/, "") + "/ingest";
  for (let i = 0; i < parts; i++) {
    const headers = {
      Authorization: "Bearer " + config.token,
      "Content-Type": "text/plain; charset=utf-8",
      "X-Id": id,
      "X-Part": String(i),
      "X-Parts": String(Math.ceil(payload.length / CHUNK) || 1),
      "X-Ts": String(record.startedAt || 0),
    };
    if (i === 0) {
      headers["X-Meta"] = encodeURIComponent(JSON.stringify(meta));
      headers["X-Keep-Days"] = String(config.keepDays === 0 ? 0 : config.keepDays || 14);
      headers["X-Max-MB"] = String(config.maxSize || 1024);
    }
    utils.fetch({ url: base, method: "POST", headers: headers, body: payload.slice(i * CHUNK, (i + 1) * CHUNK) });
  }
}
