// New API request processing plugin: Base64 Image to URL
// Uploads inline (base64 / data URL) images to your own image store and sends
// links upstream instead. Use it on channels whose upstream refuses inline images.
//
// Companion Worker: see image-to-url/worker/ in https://github.com/565431hzhang/newapi-plugins

export const meta = {
  apiVersion: 1,
  key: "image-to-url",
  name: {en: "Base64 Image to URL", zh: "Base64 图片转链接"},
  icon: "text:IU",
  version: "1.0.0",
  author: {name: "565431hzhang", url: "https://github.com/565431hzhang"},
  website: "https://github.com/565431hzhang/newapi-plugins/tree/main/image-to-url",
  description: {
    en: "Upload inline images to your store and send links upstream",
    zh: "把内联图片上传到你的存储，改用链接发给上游",
  },
  // A failed upload never blocks the request: it goes upstream unchanged.
  optional: true,
  configSchema: {
    type: "object",
    required: ["endpoint", "token"],
    properties: {
      endpoint: {
        type: "string",
        format: "url",
        title: {en: "Upload service address", zh: "上传服务地址"},
        description: {en: "Address of the image-to-url Worker", zh: "image-to-url Worker 的地址"},
        examples: ["https://img2url.example.workers.dev"],
      },
      token: {
        type: "string",
        format: "password",
        minLength: 8,
        title: {en: "Upload token", zh: "上传令牌"},
        description: {en: "UPLOAD_TOKEN set on the Worker", zh: "Worker 上设置的 UPLOAD_TOKEN"},
      },
      minBytes: {
        type: "integer",
        minimum: 0,
        unit: "byte",
        default: 0,
        title: {en: "Minimum image size", zh: "最小图片大小"},
        description: {en: "Smaller images stay inline", zh: "小于此大小的图片保持内联"},
      },
      maxImages: {
        type: "integer",
        minimum: 1,
        maximum: 32,
        default: 32,
        title: {en: "Maximum images per request", zh: "每个请求最多转换的图片数"},
        description: {en: "Images past this count stay inline", zh: "超出部分保持内联"},
      },
      gemini: {
        type: "boolean",
        default: false,
        title: {en: "Convert Gemini inline images", zh: "转换 Gemini 内联图片"},
        description: {
          en: "Send Gemini inlineData as fileData links; only for upstreams that fetch links",
          zh: "把 Gemini 的 inlineData 改为 fileData 链接，仅适用于会下载链接的上游",
        },
      },
    },
  },
  samples: [
    {
      name: {en: "Chat with an image", zh: "带图片的对话"},
      lang: "en",
      format: "openai",
      body: {
        model: "gpt-4o-mini",
        messages: [{role: "user", content: [{type: "text", text: "What is in this picture?"}, "[sample-image]"]}],
      },
    },
    {
      name: {en: "Claude message with an image", zh: "带图片的 Claude 消息"},
      lang: "en",
      format: "claude",
      body: {
        model: "claude-sonnet-4",
        max_tokens: 256,
        messages: [{role: "user", content: [{type: "text", text: "Describe this image."}, "[sample-image]"]}],
      },
    },
  ],
};

const BATCH = 8;        // utils.fetch sends at most 8 refs per body
const MAX_FETCHES = 4;  // utils.fetch allows 4 calls per hook call

export function validateConfig(config) {
  const endpoint = String(config.endpoint || "");
  if (!/^https?:\/\//i.test(endpoint)) throw new Error("endpoint must be an http(s) URL");
  if (!config.token || String(config.token).length < 8) throw new Error("token must be at least 8 characters");
}

export function ingress(ctx, req) {
  const config = ctx.config || {};
  const media = Array.isArray(req.media) ? req.media : [];
  if (!media.length || !config.endpoint || !config.token) return {action: "continue"};

  const minBytes = Number(config.minBytes || 0);
  const maxImages = Math.min(Number(config.maxImages || 32), BATCH * MAX_FETCHES);

  const targets = [];
  for (const item of media) {
    if (targets.length >= maxImages) break;
    if (!item || typeof item.path !== "string") continue;
    if (!String(item.mimeType || "").toLowerCase().startsWith("image/")) continue;
    if (typeof item.bytes === "number" && item.bytes < minBytes) continue;
    const target = planTarget(req.body, item, config);
    if (target) targets.push(target);
  }
  if (!targets.length) return {action: "continue"};

  const base = String(config.endpoint).replace(/\/+$/, "");
  const urls = [];
  for (let i = 0; i < targets.length; i += BATCH) {
    const chunk = targets.slice(i, i + BATCH);
    const res = utils.fetch({
      url: base + "/upload",
      method: "POST",
      headers: {"Authorization": "Bearer " + config.token, "Content-Type": "application/json"},
      body: JSON.stringify({images: chunk.map((t) => "[media:" + t.index + "]")}),
    });
    if (res.status !== 200) throw new Error("upload service answered HTTP " + res.status);
    const got = res.body && Array.isArray(res.body.urls) ? res.body.urls : null;
    if (!got || got.length !== chunk.length) throw new Error("upload service returned an invalid reply");
    for (const u of got) {
      if (typeof u !== "string" || !/^https?:\/\//i.test(u)) throw new Error("upload service returned an invalid URL");
      urls.push(u);
    }
  }

  const ops = [];
  targets.forEach((t, i) => { for (const op of t.ops(urls[i])) ops.push(op); });

  return {
    action: "continue",
    effects: [{type: "json.patch", ops}],
    findings: [{rule: "uploaded", category: "image", count: targets.length}],
    notice: {
      en: targets.length + (targets.length === 1 ? " image was sent as a link" : " images were sent as links"),
      zh: "已将 " + targets.length + " 张图片改为链接发送",
    },
  };
}

// Works out how to swap one inline image for a link, by where it sits in the body.
function planTarget(body, item, config) {
  const path = item.path;
  const segs = parsePointer(path);
  if (!segs.length) return null;
  const last = segs[segs.length - 1];
  const parentPath = toPointer(segs.slice(0, -1));
  const parent = getAt(body, segs.slice(0, -1));

  // Claude: {type: "base64", media_type, data} -> {type: "url", url}
  if (last === "data" && parent && typeof parent === "object" && parent.type === "base64") {
    return {index: item.index, ops: (url) => [{op: "replace", path: parentPath, value: {type: "url", url}}]};
  }

  // Gemini: {inlineData: {mimeType, data}} -> {fileData: {mimeType, fileUri}}
  if (last === "data" && segs.length >= 2) {
    const key = segs[segs.length - 2];
    if (key === "inlineData" || key === "inline_data") {
      if (!config.gemini) return null;
      const partSegs = segs.slice(0, -2);
      const partPath = toPointer(partSegs);
      const mime = item.mimeType;
      const snake = key === "inline_data";
      const value = snake ? {mime_type: mime} : {mimeType: mime};
      return {
        index: item.index,
        ops: (url) => [
          {op: "remove", path: partPath + "/" + escapeSeg(key)},
          {op: "add", path: partPath + "/" + (snake ? "file_data" : "fileData"),
            value: Object.assign(value, snake ? {file_uri: url} : {fileUri: url})},
        ],
      };
    }
  }

  // OpenAI Chat: image_url.url ; OpenAI Responses: input_image.image_url
  if (last === "url" || last === "image_url") {
    const current = getAt(body, segs);
    if (typeof current !== "string" || current.indexOf("[media:") !== 0) return null;
    return {index: item.index, ops: (url) => [{op: "replace", path, value: url}]};
  }

  return null;
}

function parsePointer(p) {
  if (p === "" || p[0] !== "/") return [];
  return p.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function escapeSeg(s) {
  return String(s).replace(/~/g, "~0").replace(/\//g, "~1");
}

function toPointer(segs) {
  return segs.length ? "/" + segs.map(escapeSeg).join("/") : "";
}

function getAt(obj, segs) {
  let cur = obj;
  for (const s of segs) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[Number(s)] : cur[s];
  }
  return cur;
}
