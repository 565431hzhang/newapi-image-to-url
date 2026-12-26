// image-to-url Worker: stores inline images in R2 and serves them by link.
//
// POST /upload   Authorization: Bearer <UPLOAD_TOKEN>
//   body: {"images": ["data:image/png;base64,...", ...]}   (at most 32)
//   reply: {"urls": ["https://<host>/i/<hash>.png", ...]}
// GET  /i/<key>  public read, used by the upstream model service
//
// Bindings: BUCKET (R2). Secret: UPLOAD_TOKEN.
// Optional vars: PUBLIC_BASE (link prefix, default this Worker's origin),
//                MAX_BYTES (per image, default 20 MiB), CACHE_SECONDS (default 86400).

import { Buffer } from "node:buffer";

const EXT = {
  "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/webp": "webp",
  "image/gif": "gif", "image/bmp": "bmp", "image/heic": "heic", "image/heif": "heif",
  "image/avif": "avif", "image/svg+xml": "svg", "image/tiff": "tiff",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/upload") {
        if (request.method !== "POST") return json({error: "method not allowed"}, 405);
        return await upload(request, env, url);
      }
      if (url.pathname.startsWith("/i/")) {
        if (request.method !== "GET" && request.method !== "HEAD") return json({error: "method not allowed"}, 405);
        return await serve(request, env, url);
      }
      if (url.pathname === "/" || url.pathname === "/health") return new Response("ok\n");
      return json({error: "not found"}, 404);
    } catch (err) {
      return json({error: String(err && err.message || err).slice(0, 200)}, 500);
    }
  },
};

async function upload(request, env, url) {
  if (!env.UPLOAD_TOKEN) return json({error: "UPLOAD_TOKEN is not set"}, 500);
  const auth = request.headers.get("Authorization") || "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!safeEqual(given, env.UPLOAD_TOKEN)) return json({error: "unauthorized"}, 401);

  let payload;
  try { payload = await request.json(); } catch { return json({error: "body must be JSON"}, 400); }
  const images = payload && Array.isArray(payload.images) ? payload.images : null;
  if (!images || !images.length) return json({error: "images must be a non-empty array"}, 400);
  if (images.length > 32) return json({error: "at most 32 images per request"}, 400);

  const maxBytes = Number(env.MAX_BYTES || 20 * 1024 * 1024);
  const base = String(env.PUBLIC_BASE || url.origin).replace(/\/+$/, "");
  const cacheSeconds = Number(env.CACHE_SECONDS || 86400);

  const urls = [];
  for (let i = 0; i < images.length; i++) {
    const parsed = parseDataUrl(images[i]);
    if (!parsed) return json({error: `images[${i}] is not a base64 image data URL`}, 400);
    const bytes = Buffer.from(parsed.data, "base64");
    if (!bytes.length) return json({error: `images[${i}] is empty`}, 400);
    if (bytes.length > maxBytes) return json({error: `images[${i}] exceeds ${maxBytes} bytes`}, 413);

    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Buffer.from(digest).toString("hex").slice(0, 40);
    const key = `i/${hash}.${EXT[parsed.mime] || "bin"}`;

    // Same image already stored (a retry, or a repeated screenshot): reuse it.
    const exists = await env.BUCKET.head(key);
    if (!exists) {
      await env.BUCKET.put(key, bytes, {
        httpMetadata: {contentType: parsed.mime, cacheControl: `public, max-age=${cacheSeconds}`},
      });
    }
    urls.push(`${base}/${key}`);
  }
  return json({urls});
}

async function serve(request, env, url) {
  const key = decodeURIComponent(url.pathname.slice(1));
  if (!/^i\/[0-9a-f]{40}\.[a-z]{2,5}$/.test(key)) return json({error: "not found"}, 404);
  const object = request.method === "HEAD" ? await env.BUCKET.head(key) : await env.BUCKET.get(key);
  if (!object) return json({error: "not found"}, 404);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Content-Length", String(object.size));
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "public, max-age=86400");
  return new Response(request.method === "HEAD" ? null : object.body, {headers});
}

function parseDataUrl(value) {
  if (typeof value !== "string" || !value.startsWith("data:")) return null;
  const comma = value.indexOf(",");
  if (comma < 0) return null;
  const header = value.slice(5, comma).split(";").map((s) => s.trim().toLowerCase());
  const mime = header[0];
  if (!mime.startsWith("image/") || !header.includes("base64")) return null;
  return {mime, data: value.slice(comma + 1)};
}

function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {"Content-Type": "application/json; charset=utf-8"},
  });
}
