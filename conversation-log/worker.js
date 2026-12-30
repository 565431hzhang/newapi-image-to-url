// convlog: stores New API conversation records sent by the conversation-log
// plugin in D1, spread over the DB0..DBn bindings, and serves a viewer.
const SHARD_LIMIT = 470 * 1024 * 1024; // free D1: 500 MB per database
const DAY_OPTS = [0, 7, 14, 21, 28];
const MB_OPTS = [256, 512, 1024, 2048];
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS rec (id TEXT NOT NULL, part INTEGER NOT NULL, parts INTEGER NOT NULL, ts INTEGER NOT NULL, token TEXT, model TEXT, meta TEXT, body TEXT, size INTEGER NOT NULL, PRIMARY KEY (id, part))",
  "CREATE INDEX IF NOT EXISTS rec_ts ON rec (ts)",
  "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)",
  "CREATE TABLE IF NOT EXISTS img (k TEXT PRIMARY KEY, ts INTEGER NOT NULL, data TEXT NOT NULL, size INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS img_ts ON img (ts)",
  "CREATE TABLE IF NOT EXISTS blob (k TEXT NOT NULL, part INTEGER NOT NULL, ts INTEGER NOT NULL, mime TEXT, parts INTEGER, data BLOB NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (k, part))",
  "CREATE INDEX IF NOT EXISTS blob_ts ON blob (ts)",
];
const MIGRATE = [
  "ALTER TABLE rec ADD COLUMN conv TEXT",
  "ALTER TABLE rec ADD COLUMN hall TEXT",
  "CREATE INDEX IF NOT EXISTS rec_hall ON rec (hall)",
  "CREATE INDEX IF NOT EXISTS rec_conv ON rec (conv, ts)",
  "ALTER TABLE rec ADD COLUMN client TEXT",
  "ALTER TABLE rec ADD COLUMN ckey TEXT",
  "CREATE INDEX IF NOT EXISTS rec_ckey ON rec (ckey, ts)",
];
const RETRY_MS = 15 * 60 * 1000; // the same history again counts as a retry only this soon

// The session key a client puts in its request: prompt_cache_key (Codex,
// Claude Code through OpenAI format, Cherry...) or the session in Anthropic's
// metadata.user_id. Every request of one session carries the same one.
function cacheKey(body) {
  let m = body.match(/"prompt_cache_key"\s*:\s*"([^"\\]{6,200})"/);
  if (!m) m = body.match(/"user_id"\s*:\s*"[^"]*?session_([0-9a-f-]{16,64})/);
  return m ? m[1] : null;
}

function shards(env) {
  const list = [];
  for (let i = 0; env["DB" + i]; i++) list.push(env["DB" + i]);
  return list;
}

async function ensure(db) {
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  for (const s of MIGRATE) { try { await db.prepare(s).run(); } catch (e) {} }
}

async function getKV(env, k, d) {
  const r = await env.DB0.prepare("SELECT v FROM kv WHERE k=?").bind(k).first();
  return r ? r.v : d;
}
async function setKV(env, k, v) {
  await env.DB0.prepare("INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, String(v)).run();
}

function eq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

function cookie(req, name) {
  const m = (req.headers.get("Cookie") || "").match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : "";
}

function html(body, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
function json(v, status = 200) {
  return new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

// The client app, read from the request's own system prompt or instructions.
const CLIENTS = [
  ["Claude Code", /security monitor for autonomous AI coding agents|You are Claude Code|Anthropic's official CLI for Claude|Claude Agent SDK/],
  ["Antigravity", /You are Antigravity|Antigravity, a powerful agentic/],
  ["Codex", /You are Codex|Codex CLI/],
  ["Gemini CLI", /Gemini CLI|interactive CLI agent specializing in software engineering/],
  ["Claude Desktop", /Claude Desktop|Claude for Desktop/],
  ["Cherry Studio Mobile", /Cherry Studio Mobile/],
  ["Cherry Studio", /Cherry ?Studio/],
  ["Cline", /You are Cline\b/],
  ["Roo Code", /You are Roo\b/],
  ["Kilo Code", /You are Kilo Code/],
  ["OpenCode", /You are opencode|You are OpenCode/],
  ["Cursor", /operating in Cursor|in the Cursor IDE/],
  ["GitHub Copilot", /GitHub Copilot/],
  ["Kiro", /You are Kiro\b/],
  ["Qwen Code", /Qwen Code/],
  ["iFlow CLI", /iFlow CLI/],
  ["LobeChat", /LobeChat|LobeHub/],
  ["Chatbox", /Chatbox/],
  ["NextChat", /NextChat|ChatGPT Next Web/],
];
function detectClient(body) {
  const at = body.indexOf('"request":');
  if (at < 0) return null;
  const seg = body.slice(at, at + 300000);
  for (const [name, re] of CLIENTS) if (re.test(seg)) return name;
  return null;
}

async function ingest(req, env) {
  const auth = req.headers.get("Authorization") || "";
  if (!eq(auth, "Bearer " + env.INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);
  const id = req.headers.get("X-Id") || "";
  const part = parseInt(req.headers.get("X-Part") || "0", 10);
  const parts = parseInt(req.headers.get("X-Parts") || "1", 10);
  if (!/^\d{8}-\d{6}-[0-9a-f]{8,32}$/.test(id) || !(part >= 0 && part < 8) || !(parts >= 1 && parts <= 8)) return json({ error: "bad id" }, 400);
  const body = await req.text();
  let meta = null, ts = Date.now(), token = "", model = "", conv = null, hall = null, client = null, ckey = null;
  if (part === 0) {
    try {
      meta = decodeURIComponent(req.headers.get("X-Meta") || "{}");
      const m = JSON.parse(meta);
      ts = Number(m.startedAt) || ts;
      token = (m.token && m.token.name) || "";
      model = m.model || "";
      hall = m.hall || null;
      ckey = cacheKey(body);
      if (ckey) ckey = token + "|" + ckey;
      conv = await findConv(env, Array.isArray(m.prev) ? m.prev.slice(0, 8) : [], hall, ckey, ts) || id;
    } catch (e) { meta = meta || "{}"; conv = id; }
    client = detectClient(body);
    const days = parseInt(req.headers.get("X-Keep-Days") || "14", 10);
    const mb = parseInt(req.headers.get("X-Max-MB") || "1024", 10);
    if (DAY_OPTS.includes(days) && MB_OPTS.includes(mb)) {
      const cur = await getKV(env, "conf", "");
      const conf = days + "/" + mb;
      if (cur !== conf) await setKV(env, "conf", conf);
    }
  } else {
    ts = Number(req.headers.get("X-Ts")) || ts;
  }
  const list = shards(env);
  let idx = Math.min(parseInt(await getKV(env, "cur", "0"), 10) || 0, list.length - 1);
  const db = list[idx];
  const r = await db.prepare("INSERT OR REPLACE INTO rec (id,part,parts,ts,token,model,meta,body,size,conv,hall,client,ckey) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(id, part, parts, ts, token, model, meta, body, new TextEncoder().encode(body).length + (meta ? meta.length : 0), conv, hall, client, ckey).run();
  // A long request's key can sit past the first part: join its session now.
  if (part > 0) await lateKey(env, id, body).catch(() => {});
  const sizeAfter = r.meta && r.meta.size_after;
  if (sizeAfter && sizeAfter > SHARD_LIMIT && list.length > 1) await rotate(env, list, idx);
  return json({ ok: true, shard: idx });
}

// The conversation of a request: the session its client named (ckey), else
// the newest earlier record whose whole history is a prefix of this one
// (prev), else one with this exact history sent just before (a retry).
async function findConv(env, prev, hall, ckey, ts) {
  const best = async (sql, binds) => {
    const res = await Promise.all(shards(env).map((db) => db.prepare(sql).bind(...binds).first().catch(() => null)));
    let b = null;
    for (const r of res) if (r && (!b || r.ts > b.ts)) b = r;
    return b ? b.conv : null;
  };
  if (ckey) {
    const c = await best("SELECT conv, ts FROM rec WHERE part=0 AND ckey=? AND conv IS NOT NULL ORDER BY ts DESC LIMIT 1", [ckey]);
    if (c) return c;
  }
  const keys = prev.filter((x) => typeof x === "string" && /^[0-9a-f]{8,64}$/.test(x));
  if (keys.length) {
    const c = await best("SELECT conv, ts FROM rec WHERE part=0 AND hall IN (" + keys.map(() => "?").join(",") + ") AND conv IS NOT NULL ORDER BY ts DESC LIMIT 1", keys);
    if (c) return c;
  }
  if (hall && /^[0-9a-f]{8,64}$/.test(hall)) {
    const c = await best("SELECT conv, ts FROM rec WHERE part=0 AND hall=? AND ts>=? AND conv IS NOT NULL ORDER BY ts DESC LIMIT 1", [hall, (ts || Date.now()) - RETRY_MS]);
    if (c) return c;
  }
  return null;
}

async function lateKey(env, id, body) {
  const k = cacheKey(body);
  if (!k) return;
  for (const db of shards(env)) {
    const r = await db.prepare("SELECT token, ts, ckey, conv FROM rec WHERE id=? AND part=0").bind(id).first().catch(() => null);
    if (!r || r.ckey) continue;
    const ckey = (r.token || "") + "|" + k;
    const prevConv = await findConv(env, [], null, ckey, r.ts);
    await Promise.all(shards(env).map((d) => d.prepare("UPDATE rec SET ckey=?" + (prevConv ? ", conv=?" : "") + " WHERE id=?").bind(...(prevConv ? [ckey, prevConv, id] : [ckey, id])).run().catch(() => null)));
    return;
  }
}

// Regroup every record under the rules above, oldest first.
async function regroup(env) {
  const all = [];
  for (const db of shards(env)) {
    const rows = await db.prepare(`SELECT id, part, ts, token, CASE WHEN part=0 THEN meta END AS meta, CASE WHEN instr(body, '"prompt_cache_key"') > 0 THEN substr(body, instr(body, '"prompt_cache_key"'), 300) WHEN instr(body, '"user_id"') > 0 THEN substr(body, instr(body, '"user_id"'), 300) ELSE '' END AS body FROM rec ORDER BY ts`).all();
    for (const r of rows.results) all.push(r);
  }
  const recs = new Map();
  for (const r of all) {
    let e = recs.get(r.id);
    if (!e) { e = { id: r.id, ts: r.ts, token: r.token || "", ckey: null, prev: [], hall: null }; recs.set(r.id, e); }
    if (r.part === 0) {
      e.ts = r.ts; e.token = r.token || "";
      try { const m = JSON.parse(r.meta || "{}"); e.prev = Array.isArray(m.prev) ? m.prev : []; e.hall = m.hall || null; } catch (x) {}
    }
    if (!e.ckey) { const k = cacheKey(r.body || ""); if (k) e.ckey = e.token + "|" + k; }
  }
  const list = [...recs.values()].sort((a, b) => a.ts - b.ts);
  const byKey = new Map(), byHall = new Map();
  for (const e of list) {
    let conv = null;
    if (e.ckey && byKey.has(e.ckey)) conv = byKey.get(e.ckey);
    if (!conv) for (const p of e.prev) if (byHall.has(p)) { conv = byHall.get(p).conv; break; }
    if (!conv && e.hall && byHall.has(e.hall) && e.ts - byHall.get(e.hall).ts <= RETRY_MS) conv = byHall.get(e.hall).conv;
    e.conv = conv || e.id;
    if (e.ckey) byKey.set(e.ckey, e.conv);
    if (e.hall) byHall.set(e.hall, { conv: e.conv, ts: e.ts });
  }
  let changed = 0;
  for (const db of shards(env)) {
    const stmts = list.map((e) => db.prepare("UPDATE rec SET conv=?, ckey=? WHERE id=?").bind(e.conv, e.ckey, e.id));
    for (let i = 0; i < stmts.length; i += 50) { const rs = await db.batch(stmts.slice(i, i + 50)); for (const x of rs) changed += (x.meta && x.meta.changes) || 0; }
  }
  return { records: list.length, convs: new Set(list.map((e) => e.conv)).size, rowsUpdated: changed };
}

async function putImage(req, env) {
  const auth = req.headers.get("Authorization") || "";
  if (!eq(auth, "Bearer " + env.INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);
  const text = await req.text();
  const km = text.match(/"k"\s*:\s*"(b\d{1,9})"/);
  const i = text.indexOf('"d":"data:');
  if (!km || i < 0) return json({ error: "bad image" }, 400);
  const data = text.slice(i + 5, text.indexOf('"', i + 5));
  if (!/^data:image\/[a-z0-9.+-]+;base64,/.test(data) || data.length > 1950000) return json({ error: "bad image" }, 400);
  const list = shards(env);
  const idx = Math.min(parseInt(await getKV(env, "cur", "0"), 10) || 0, list.length - 1);
  await list[idx].prepare("INSERT OR REPLACE INTO img (k,ts,data,size) VALUES (?,?,?,?)").bind(km[1], Date.now(), data, data.length).run();
  return json({ ok: true });
}

// A file of a request (image, PDF, audio...), streamed in as the body
// {"d":"data:<mime>;base64,..."} the gateway host fills in. The base64 text is
// stored as it arrives in rows of under 2 MB, never decoded or parsed here.
const BLOB_ROW = 1900000;
const DEC = new TextDecoder("latin1");
const BLOB_MAX = 42 * 1024 * 1024;
async function putFile(req, env, url) {
  const auth = req.headers.get("Authorization") || "";
  if (!eq(auth, "Bearer " + env.INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);
  const k = url.searchParams.get("k") || "";
  if (!/^b\d{1,10}$/.test(k) || !req.body) return json({ error: "bad file" }, 400);
  const list = shards(env);
  let idx = Math.min(parseInt(await getKV(env, "cur", "0"), 10) || 0, list.length - 1);
  // A shard must stay under D1's 500 MB, so a file that would not fit moves
  // writing to the next shard first.
  const need = parseInt(req.headers.get("Content-Length") || "0", 10) || 45 * 1024 * 1024;
  const probe = await list[idx].prepare("SELECT 1").run();
  if (list.length > 1 && probe.meta && probe.meta.size_after && probe.meta.size_after + need > SHARD_LIMIT) { await rotate(env, list, idx); idx = (idx + 1) % list.length; }
  const db = list[idx];
  const ts = Date.now();
  const reader = req.body.getReader();
  let head = new Uint8Array(0), mime = null;
  let buf = new Uint8Array(BLOB_ROW), n = 0, part = 0, total = 0;
  const flush = async (len) => {
    if (part === 0) await db.prepare("DELETE FROM blob WHERE k=?").bind(k).run();
    await db.prepare("INSERT INTO blob (k,part,ts,mime,data,size) VALUES (?,?,?,?,?,?)").bind(k, part, ts, mime, DEC.decode(buf.subarray(0, len)), len).run();
    part++;
  };
  const put = async (bytes) => {
    let off = 0;
    while (off < bytes.length) {
      if (n === BLOB_ROW) { await flush(BLOB_ROW - 16); buf.copyWithin(0, BLOB_ROW - 16); n = 16; }
      const take = Math.min(bytes.length - off, BLOB_ROW - n);
      buf.set(bytes.subarray(off, off + take), n); n += take; off += take;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > BLOB_MAX) { try { await reader.cancel(); } catch (e) {} return json({ error: "too large" }, 413); }
    if (mime === null) {
      const h = new Uint8Array(head.length + value.length); h.set(head); h.set(value, head.length); head = h;
      const text = new TextDecoder().decode(head.subarray(0, 400));
      const m = text.match(/"d"\s*:\s*"data:([a-zA-Z0-9.+\/-]{1,100})(?:;[^,"]{0,100})?;base64,/);
      if (m) { mime = m[1]; const at = new TextEncoder().encode(text.slice(0, m.index + m[0].length)).length; await put(head.subarray(at)); head = null; }
      else if (head.length > 400) return json({ error: "bad file" }, 400);
      continue;
    }
    await put(value);
  }
  if (mime === null) return json({ error: "bad file" }, 400);
  while (n > 0 && (buf[n - 1] === 0x22 || buf[n - 1] === 0x7d || buf[n - 1] <= 0x20)) n--;
  if (n > 0 || part === 0) await flush(n);
  await db.prepare("UPDATE blob SET parts=? WHERE k=? AND part=0").bind(part, k).run();
  return json({ ok: true, parts: part });
}

async function getFile(k, env) {
  const list = shards(env);
  const heads = await Promise.all(list.map((db) => db.prepare("SELECT ts, mime, parts FROM blob WHERE k=? AND part=0").bind(k).first().catch(() => null)));
  let bi = -1;
  heads.forEach((r, i) => { if (r && r.parts && (bi < 0 || r.ts > heads[bi].ts)) bi = i; });
  if (bi < 0) return null;
  const db = list[bi], h = heads[bi];
  let i = -1;
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async pull(ctl) {
      if (i < 0) { ctl.enqueue(enc.encode("data:" + h.mime + ";base64,")); i = 0; return; }
      if (i >= h.parts) { ctl.close(); return; }
      const r = await db.prepare("SELECT data FROM blob WHERE k=? AND part=?").bind(k, i).first();
      i++;
      if (!r) { ctl.close(); return; }
      ctl.enqueue(typeof r.data === "string" ? enc.encode(r.data) : new Uint8Array(r.data));
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/plain", "X-Mime": h.mime, "Cache-Control": "private, max-age=86400" } });
}

async function getImage(k, env) {
  if (!/^b\d{1,10}$/.test(k)) return new Response("bad", { status: 400 });
  const res = await Promise.all(shards(env).map((db) => db.prepare("SELECT data, ts FROM img WHERE k=?").bind(k).first().catch(() => null)));
  let best = null;
  for (const r of res) if (r && (!best || r.ts > best.ts)) best = r;
  if (!best) return (await getFile(k, env)) || new Response("not found", { status: 404 });
  // The browser turns the data URL into the picture; the Worker does no decoding.
  return new Response(best.data, { headers: { "Content-Type": "text/plain", "Cache-Control": "private, max-age=86400" } });
}

async function totals(env) {
  const list = shards(env);
  const res = await Promise.all(list.map((db) => db.prepare("SELECT (SELECT COALESCE(SUM(size),0) FROM rec) AS r, ((SELECT COALESCE(SUM(size),0) FROM img) + (SELECT COALESCE(SUM(size),0) FROM blob)) AS i, (SELECT COUNT(*) FROM rec WHERE part=0) AS n").first().catch(() => ({ r: 0, i: 0, n: 0 }))));
  return res.reduce((a, x) => ({ rec: a.rec + (x.r || 0), img: a.img + (x.i || 0), n: a.n + (x.n || 0) }), { rec: 0, img: 0, n: 0 });
}

// Moves writing to the next shard; whatever that shard still holds is the
// oldest data, so it is cleared first.
async function rotate(env, list, idx) {
  const next = (idx + 1) % list.length;
  await list[next].batch([list[next].prepare("DELETE FROM rec"), list[next].prepare("DELETE FROM img"), list[next].prepare("DELETE FROM blob")]);
  await setKV(env, "cur", next);
}

async function cleanup(env) {
  const list = shards(env);
  const [days, mb] = (await getKV(env, "conf", "14/1024")).split("/").map(Number);
  if (days > 0) {
    const cutoff = Date.now() - days * 86400000;
    for (const db of list) await db.batch([db.prepare("DELETE FROM rec WHERE ts < ?").bind(cutoff), db.prepare("DELETE FROM img WHERE ts < ?").bind(cutoff), db.prepare("DELETE FROM blob WHERE ts < ?").bind(cutoff)]);
  }
  // Size cap: drop the oldest records until the total fits.
  const cap = Math.min(mb * 1024 * 1024, list.length * SHARD_LIMIT);
  const t = await totals(env);
  let total = t.rec + t.img;
  let guard = 0;
  while (total > cap && guard++ < 20) {
    const olds = await Promise.all(list.map((db) => db.prepare("SELECT MIN(ts) AS t FROM rec").first()));
    let bi = -1, bt = Infinity;
    olds.forEach((r, i) => { if (r && r.t !== null && r.t < bt) { bt = r.t; bi = i; } });
    if (bi < 0) break;
    const db = list[bi];
    const rows = await db.prepare("SELECT ts, size FROM rec ORDER BY ts LIMIT 200").all();
    let drop = 0, upto = bt;
    for (const row of rows.results) { drop += row.size; upto = row.ts; if (total - drop <= cap) break; }
    await db.batch([db.prepare("DELETE FROM rec WHERE ts <= ?").bind(upto), db.prepare("DELETE FROM img WHERE ts <= ?").bind(upto), db.prepare("DELETE FROM blob WHERE ts <= ?").bind(upto)]);
    total -= drop;
  }
  await setKV(env, "last_cleanup", new Date().toISOString() + " total=" + total + " cap=" + cap);
}

const LOGIN = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>convlog</title>
<style>body{font:16px system-ui;background:#0b1020;color:#e8ecf5;display:flex;min-height:90vh;align-items:center;justify-content:center}form{display:flex;flex-direction:column;gap:10px;width:260px}input,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #334;background:#141a30;color:inherit}</style>
<form method=post action=/login><input name=u placeholder="用户名" autocomplete=username autocapitalize=off autocorrect=off autofocus><input type=password name=p placeholder="密码" autocomplete=current-password><button>登录</button></form>`;

const APP = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>对话记录</title>
<style>
:root{--bg:#0b1020;--card:#141a30;--line:#232a45;--dim:#8a93ad;--fg:#e8ecf5;--acc:#4f8cff}
*{box-sizing:border-box}body{font:15px/1.55 system-ui,-apple-system,"PingFang SC",sans-serif;margin:0;background:var(--bg);color:var(--fg)}
header{position:sticky;top:0;z-index:5;background:#0b1020f2;backdrop-filter:blur(6px);padding:10px 14px;border-bottom:1px solid var(--line);display:flex;gap:8px;flex-wrap:wrap;align-items:center}
input,select,button{font:inherit;padding:6px 10px;border-radius:8px;border:1px solid #334;background:var(--card);color:inherit}button{cursor:pointer}
main{padding:12px 14px;max-width:1000px;margin:auto}
.row{padding:10px 12px;border:1px solid var(--line);border-radius:10px;margin:8px 0;cursor:pointer}.row:hover{background:var(--card)}
.dim{color:var(--dim);font-size:13px}.err{color:#ff6b6b}
.msg{border-left:3px solid #445;padding:6px 10px;margin:10px 0;white-space:pre-wrap;word-break:break-word}
.role{font-size:12px;color:var(--dim);text-transform:uppercase;cursor:pointer;user-select:none;-webkit-user-select:none}.tg{width:12px;height:12px;margin-left:6px;vertical-align:-1px;display:inline-block;transition:transform .15s}.msg.fold>.role .tg{transform:rotate(180deg)}.msg.fold>.body{display:none}
.user{border-color:#4f8cff}.assistant,.model{border-color:#3ecf8e}.system,.developer{border-color:#f5a524}.tool,.function_call_output{border-color:#b07cff}.reasoning,.thinking{border-color:#6b7280}.function_call{border-color:#e879f9}
img.pic{max-width:100%;max-height:420px;border-radius:6px;display:block;margin:6px 0;cursor:zoom-in}
pre{white-space:pre-wrap;word-break:break-word;background:var(--card);padding:8px;border-radius:8px;font-size:12px;margin:4px 0}
a{color:#7aa7ff}.bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
.ring{display:flex;align-items:center;gap:8px;margin-left:auto}.ring svg{width:40px;height:40px}
.turns{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}.turn{padding:4px 8px;border:1px solid var(--line);border-radius:8px;font-size:13px;cursor:pointer}.turn.on{border-color:var(--acc);background:#18224a}
#zoom{position:fixed;inset:0;background:#000d;display:none;align-items:center;justify-content:center;z-index:9}#zoom img{max-width:96vw;max-height:96vh}
.pager{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:8px 0}.pager button[disabled]{opacity:.4}
.fp{max-width:1000px;margin:10px auto;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:#0f1428}.fp label{margin-right:12px;white-space:nowrap;display:inline-block;margin-bottom:4px}.fp .del{background:#5a1a1a;border-color:#a33}
</style>
<header><b>对话记录</b><input id=q placeholder="令牌/模型/内容/记录号" size=16><input id=d type=date><button id=go>查询</button><button id=exl title="导出本页对话">导出本页</button><button id=fm>文件管理</button>
<div class=ring id=ring title=""><svg viewBox="0 0 36 36"><circle cx=18 cy=18 r=15.9 fill=none stroke="#232a45" stroke-width=4 /><circle id=arc cx=18 cy=18 r=15.9 fill=none stroke="#4f8cff" stroke-width=4 stroke-dasharray="0 100" transform="rotate(-90 18 18)" stroke-linecap=round /></svg><div><div id=pct style="font-weight:600">-</div><div class=dim id=cap></div></div></div></header>
<div id=fp class=fp style="display:none"></div><main id=m></main><div id=zoom onclick="this.style.display='none'"><img></div>
<script>
const $=s=>document.querySelector(s),m=$('#m');
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmtTs=t=>new Date(t).toLocaleString('zh-CN',{hour12:false});
const fmtB=b=>b>=1073741824?(b/1073741824).toFixed(2)+' GB':b>=1048576?(b/1048576).toFixed(1)+' MB':(b/1024).toFixed(0)+' KB';
async function api(p,o){const r=await fetch(p,o);if(r.status==401){location='/login';throw 0}return r}
function download(name,text,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type:type||'application/json'}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)}
async function stats(){try{const s=await (await api('/api/stats')).json();const p=s.cap?Math.min(100,s.used/s.cap*100):0;
 $('#arc').setAttribute('stroke-dasharray',p.toFixed(1)+' '+(100-p).toFixed(1));$('#arc').setAttribute('stroke',p>90?'#ff6b6b':p>70?'#f5a524':'#4f8cff');
 $('#pct').textContent=p.toFixed(p<10?1:0)+'%';$('#cap').textContent=fmtB(s.used)+' / '+fmtB(s.cap)+' · '+(s.days?s.days+' 天':'不限天数');
 $('#ring').title=s.records+' 条记录（对话 '+fmtB(s.rec)+'，图片 '+fmtB(s.img)+'）· '+s.shards+' 个库 · 上次清理 '+s.last}catch(e){}}
let LIST=[],PAGE=1,SIZE=+(localStorage.cvSize||20);
function pager(j){const d=document.createElement('div');d.className='pager';
  d.innerHTML='<button data-p=1 '+(j.page<=1?'disabled':'')+'>«</button><button data-p='+(j.page-1)+' '+(j.page<=1?'disabled':'')+'>‹ 上一页</button><span>第 <input type=number min=1 max='+j.pages+' value='+j.page+' style="width:3.5em"> / '+j.pages+' 页</span><button data-p='+(j.page+1)+' '+(j.page>=j.pages?'disabled':'')+'>下一页 ›</button><button data-p='+j.pages+' '+(j.page>=j.pages?'disabled':'')+'>»</button><select>'+[10,20,30,40,50].map(n=>'<option value='+n+(n==SIZE?' selected':'')+'>每页 '+n+'</option>').join('')+'</select>';
  d.querySelectorAll('button').forEach(b=>b.onclick=()=>{PAGE=+b.dataset.p;list()});
  d.querySelector('input').onchange=e=>{PAGE=Math.min(j.pages,Math.max(1,+e.target.value||1));list()};
  d.querySelector('select').onchange=e=>{SIZE=+e.target.value;localStorage.cvSize=SIZE;PAGE=1;list()};return d}
async function list(){
  const p=new URLSearchParams();if($('#q').value)p.set('q',$('#q').value);if($('#d').value)p.set('date',$('#d').value);p.set('page',PAGE);p.set('size',SIZE);
  m.innerHTML='<p class=dim>加载中…</p>';const j=await (await api('/api/list?'+p)).json();LIST=j.convs;PAGE=j.page;
  m.innerHTML=j.total?'<p class=dim>共 '+j.total+' 个对话 · 设置在下一次请求时同步</p>':'<p class=dim>没有记录</p>';
  if(j.total)m.appendChild(pager(j));
  for(const c of LIST){const e=document.createElement('div');e.className='row';
    e.innerHTML='<div><b>'+esc(c.title||'(无文字)')+'</b></div><div class=dim>'+esc(c.model)+' · '+(c.client?esc(c.client)+' · ':'')+esc(c.token)+' · '+c.turns+' 轮'+(c.errors?' · <span class=err>'+c.errors+' 失败</span>':'')+' · '+c.tokens.toLocaleString()+' tok · $'+c.usd.toFixed(4)+'</div><div class=dim>'+fmtTs(c.first)+(c.turns>1?' → '+fmtTs(c.ts):'')+(c.turns>1&&c.lastQ&&c.lastQ!==c.title?' · 最后：'+esc(c.lastQ):'')+'</div>';
    e.onclick=()=>{location.hash='c/'+c.conv};m.appendChild(e)}
  if(j.pages>1)m.appendChild(pager(j));
}
// ---- rendering one record ----
let MEDIA={};
const fmtSz=b=>b>=1048576?(b/1048576).toFixed(1)+' MB':(b/1024).toFixed(0)+' KB';
function fileLink(n,p){const x=MEDIA[n];const name=(p&&(p.filename||p.file?.filename||p.name||p.title))||('文件 '+n);
  if(!x)return '<span class=dim>[文件 '+esc(name)+'，未保存]</span>';
  const sz=+String(x.k).slice(1);return '<a href="#" class=dl data-k="'+esc(x.k)+'" data-name="'+esc(name)+'" data-mime="'+esc(x.mime||'')+'">📎 '+esc(name)+'</a> <span class=dim>'+esc(x.mime||'')+' · '+fmtSz(sz)+'</span>'}
function imgTag(src,p){if(typeof src!=='string')return '';const mm=src.match(/^\\[media:(\\d+)\\]$/);
  if(mm){const x=MEDIA[mm[1]];if(x&&x.mime&&!/^image\\//.test(x.mime))return fileLink(mm[1],p);return x?'<img class=pic data-k="'+x.k+'" alt="图片加载中">':'<span class=dim>[图片 '+mm[1]+'，未保存]</span>'}
  return '<img class=pic loading=lazy src="'+esc(src)+'">'}
function partHTML(p){
  if(typeof p==='string')return esc(p);if(!p||typeof p!=='object')return esc(JSON.stringify(p));
  const t=p.type;
  if(typeof p.text==='string'&&(!t||/text/.test(t)))return esc(p.text);
  const src=(typeof p.image_url==='string'?p.image_url:p.image_url?.url)||(p.source?.type==='base64'?(String(p.source.data).startsWith('[media:')?p.source.data:'data:'+p.source.media_type+';base64,'+p.source.data):p.source?.url)||(p.inlineData?(String(p.inlineData.data).startsWith('[media:')?p.inlineData.data:'data:'+p.inlineData.mimeType+';base64,'+p.inlineData.data):null)||p.fileData?.fileUri;
  if(src&&(t===undefined||/image/.test(t)||p.inlineData||p.fileData))return imgTag(src,p);
  if(t==='tool_result'||t==='function_call_output')return block('tool result',contentHTML(p.content??p.output),'tool',true);
  if(t==='tool_use')return block('tool call · '+(p.name||''),'<pre>'+esc(JSON.stringify(p.input,null,1))+'</pre>','function_call',true);
  if(t==='thinking'&&p.thinking)return block('thinking',esc(p.thinking),'thinking',true);
  const ms=[...JSON.stringify(p).matchAll(/\\[media:(\\d+)\\]/g)];if(ms.length)return ms.map(x=>fileLink(x[1],p)).join('<br>');
  return '<pre>'+esc(JSON.stringify(p,null,1))+'</pre>';
}
function contentHTML(c){if(c==null)return '';if(typeof c==='string')return esc(c);if(Array.isArray(c))return c.map(partHTML).join('\\n');return partHTML(c)}
function block(title,inner,cls,open){return '<div class="msg '+esc(cls)+(open?'':' fold')+'"><div class=role>'+esc(title)+'<span class=tg>▾</span></div><div class=body>'+inner+'</div></div>'}
function msg(role,c,extra){const open=true;return block(role,contentHTML(c)+(extra?'<pre>'+esc(extra)+'</pre>':''),role,open)}
function requestHTML(b){
  if(!b)return '<p class=dim>请求体不是 JSON</p>';let h='';
  if(b.system)h+=msg('system',b.system);if(b.instructions)h+=msg('system',b.instructions);
  if(b.systemInstruction||b.system_instruction)h+=msg('system',(b.systemInstruction||b.system_instruction).parts);
  for(const x of b.messages||[])h+=msg(x.role,x.content,x.tool_calls?JSON.stringify(x.tool_calls,null,1):'');
  if(typeof b.input==='string')h+=msg('user',b.input);
  else for(const x of (Array.isArray(b.input)?b.input:[])){
    if(x.type==='function_call')h+=block('tool call · '+x.name,'<pre>'+esc(x.arguments)+'</pre>','function_call',true);
    else if(x.type==='function_call_output')h+=block('tool result',contentHTML(x.output),'tool',true);
    else if(x.type==='reasoning')h+=block('reasoning',esc((x.summary||[]).map(s=>s.text).join('\\n')||JSON.stringify(x)),'reasoning',true);
    else h+=msg(x.role||x.type||'item',x.content??x.text??x);
  }
  for(const x of b.contents||[])h+=msg(x.role||'user',x.parts);
  if(b.prompt)h+=msg('user',b.prompt);
  if(b.tools)h+=block('tools ('+b.tools.length+')','<pre>'+esc(JSON.stringify(b.tools,null,1))+'</pre>','system',false);
  return h;
}
function replyOf(res){
  let text='',think='',tools=[];if(!res)return {text,think,tools};
  const take=d=>{if(!d||typeof d!=='object')return;
    for(const ch of d.choices||[]){const x=ch.delta||ch.message||{};if(typeof x.content==='string')text+=x.content;if(x.reasoning_content)think+=x.reasoning_content;if(typeof x.reasoning==='string')think+=x.reasoning;if(x.tool_calls)tools.push(x.tool_calls)}
    const ty=d.type||'';
    if(ty==='response.output_text.delta')text+=d.delta||'';
    if(/reasoning.*text\\.delta/.test(ty)&&typeof d.delta==='string')think+=d.delta;
    if(ty==='response.output_item.done'&&d.item&&/call/.test(d.item.type))tools.push(d.item);
    if(ty==='response.failed'||ty==='error')tools.push(d);
    if(ty==='content_block_delta'){const x=d.delta||{};if(x.text)text+=x.text;if(x.thinking)think+=x.thinking}
    if(ty==='content_block_start'&&d.content_block?.type==='tool_use')tools.push(d.content_block);
    for(const c of d.candidates||[])for(const p of c.content?.parts||[]){if(p.thought)think+=p.text||'';else if(p.text)text+=p.text;if(p.functionCall)tools.push(p.functionCall)}
    if(!ty&&Array.isArray(d.content))for(const p of d.content){if(p.type==='text')text+=p.text;if(p.type==='thinking')think+=p.thinking;if(p.type==='tool_use')tools.push(p)}
    if(!res.events&&Array.isArray(d.output))for(const o of d.output){if(o.type==='message')for(const p of o.content||[])text+=p.text||'';else if(o.type==='reasoning')think+=(o.summary||[]).map(s=>s.text).join('\\n');else if(/call/.test(o.type))tools.push(o)}
  };
  if(res.events)for(const e of res.events)take(e.data);else take(res.body);
  return {text,think,tools};
}
function toMarkdown(rec){
  const b=rec.request||{},meta=rec.meta||{},r=replyOf(rec.response);const out=['# '+(meta.title||meta.id),'','- 模型：'+meta.model,'- 时间：'+fmtTs(meta.startedAt),'- 令牌：'+(meta.token?.name||''),'- 用量：'+(meta.usage?.promptTokens??'-')+' / '+(meta.usage?.completionTokens??'-')+' tok，$'+(meta.cost?.usd??'-'),''];
  const txt=c=>typeof c==='string'?c:Array.isArray(c)?c.map(p=>typeof p==='string'?p:p.text??(p.type&&/image/.test(p.type)||p.inlineData||p.source?'[图片]':'')).join('\\n'):'';
  const items=[];if(b.system)items.push(['system',txt(b.system)]);if(b.instructions)items.push(['system',b.instructions]);
  for(const x of b.messages||[])items.push([x.role,txt(x.content)]);
  if(Array.isArray(b.input))for(const x of b.input){if(x.type==='function_call')items.push(['tool call',x.name+' '+x.arguments]);else if(x.type==='function_call_output')items.push(['tool result',txt(x.output)]);else if(x.role)items.push([x.role,txt(x.content)])}else if(typeof b.input==='string')items.push(['user',b.input]);
  for(const x of b.contents||[])items.push([x.role,txt(x.parts)]);
  for(const [role,t] of items){out.push('## '+role,'',t,'')}
  if(r.think)out.push('## assistant（思考）','',r.think,'');out.push('## assistant','',r.text,'');return out.join('\\n');
}
async function loadImages(){for(const el of document.querySelectorAll('img[data-k]')){const k=el.dataset.k;el.removeAttribute('data-k');try{const r=await fetch('/api/img/'+k);if(r.ok){el.src=await r.text();el.alt=''}else el.replaceWith(Object.assign(document.createElement('span'),{className:'dim',textContent:'[图片未保存]'}))}catch(e){}}}
document.addEventListener('click',e=>{if(e.target.classList?.contains('pic')&&e.target.src){$('#zoom img').src=e.target.src;$('#zoom').style.display='flex'}});
let CUR=null;
async function getRec(id){const r=await api('/api/rec/'+encodeURIComponent(id));if(!r.ok)return null;const j=await r.json();try{const rec=JSON.parse(j.body);rec._truncated=j.truncated;return rec}catch(e){return {_raw:j.body,_truncated:true}}}
async function showConv(conv,pick){
  m.innerHTML='<p class=dim>加载中…</p>';
  const j=await (await api('/api/conv/'+encodeURIComponent(conv))).json();const turns=j.turns;
  if(!turns.length){m.innerHTML='<p><a href="#">← 返回</a></p><p>找不到对话（可能已被清理）</p>';return}
  const id=pick||turns[turns.length-1].id;const rec=await getRec(id);CUR={conv,turns,rec,id};
  let h='<p><a href="#">← 返回</a></p>';
  h+='<div class=turns>'+turns.map((t,i)=>'<span class="turn'+(t.id===id?' on':'')+'" data-id="'+t.id+'" title="'+esc(t.last)+'">'+(i+1)+'. '+esc(new Date(t.ts).toLocaleTimeString('zh-CN',{hour12:false}))+(t.status&&t.status!=200?' <span class=err>'+t.status+'</span>':'')+'</span>').join('')+'</div>';
  h+='<div class=bar><button id=exj>导出 JSON</button><button id=exm>导出 Markdown</button><button id=exc>导出整个对话</button><button id=fold>全部折叠</button><button id=unfold>全部展开</button></div>';
  if(!rec){m.innerHTML=h+'<p>记录已被清理</p>';bind();return}
  if(rec._raw!==undefined){m.innerHTML=h+'<p class=dim>记录被截断，显示原文</p><pre>'+esc(rec._raw.slice(0,400000))+'</pre>';bind();return}
  const meta=rec.meta||{},u=meta.usage||{};MEDIA={};for(const x of rec.media||[])MEDIA[x.index]={k:x.k,mime:x.mime};
  h+='<h3>'+esc(meta.title||meta.model)+'</h3><p class=dim>'+esc(meta.model)+' · '+esc(id)+' · '+fmtTs(meta.startedAt)+' · '+esc(meta.token?.name)+' · 渠道 '+esc(meta.channel?.id)+' · '+(u.promptTokens??'-')+' / '+(u.completionTokens??'-')+' tok · $'+(meta.cost?.usd??'-')+' · 首字 '+((meta.firstResponseMs||0)/1000).toFixed(1)+'s · 总 '+((meta.durationMs||0)/1000).toFixed(1)+'s'+(rec._truncated?' · <b>已截断</b>':'')+'</p>';
  if(rec.error)h+='<pre class=err>'+esc(JSON.stringify(rec.error,null,1))+'</pre>';
  h+='<h4>请求</h4>'+requestHTML(rec.request);
  const r=replyOf(rec.response);h+='<h4>回复</h4>';
  if(r.think)h+=block('思考过程',esc(r.think),'reasoning',true);
  h+=block('assistant',esc(r.text),'assistant',true);
  if(r.tools.length)h+=block('tool calls / 事件','<pre>'+esc(JSON.stringify(r.tools,null,1))+'</pre>','function_call',true);
  h+=block('原始 JSON','<pre>'+esc(JSON.stringify(rec,null,1).slice(0,300000))+'</pre>','system',false);
  m.innerHTML=h;bind();loadImages();
}
function bind(){
  document.querySelectorAll('.turn').forEach(e=>e.onclick=()=>{location.hash='c/'+CUR.conv+'/'+e.dataset.id});
  const name=(CUR.rec?.meta?.title||CUR.id).slice(0,30).replace(/[\\\\/:*?"<>|\\s]+/g,'_');
  $('#exj')&&($('#exj').onclick=()=>download(name+'.json',JSON.stringify(CUR.rec,null,1)));
  $('#exm')&&($('#exm').onclick=()=>download(name+'.md',toMarkdown(CUR.rec),'text/markdown'));
  $('#exc')&&($('#exc').onclick=async()=>{const all=[];for(const t of CUR.turns)all.push(await getRec(t.id));download(name+'-对话.json',JSON.stringify(all,null,1))});
  $('#fold')&&($('#fold').onclick=()=>document.querySelectorAll('.msg').forEach(d=>d.classList.add('fold')));
  $('#unfold')&&($('#unfold').onclick=()=>document.querySelectorAll('.msg').forEach(d=>d.classList.remove('fold')));
  scrollTo(0,0);
}
$('#exl').onclick=async()=>{if(!LIST.length)return alert('列表为空');if(!confirm('导出本页 '+LIST.length+' 个对话（每个对话的最后一轮包含完整历史）？'))return;
  const all=[];$('#exl').disabled=true;for(let i=0;i<LIST.length;i++){$('#exl').textContent='导出中 '+(i+1)+'/'+LIST.length;all.push(await getRec(LIST[i].last))}
  $('#exl').disabled=false;$('#exl').textContent='导出本页';download('对话记录-'+new Date().toISOString().slice(0,10)+'.json',JSON.stringify(all,null,1))};
function route(){const h=location.hash.slice(1);if(h.startsWith('c/')){const [_,c,id]=h.split('/');showConv(c,id)}else if(/^\\d{8}-\\d{6}-/.test(h)){showConv(h)}else list()}

let FILES=[];
const fmtSz2=b=>b>=1048576?(b/1048576).toFixed(1)+' MB':(b/1024).toFixed(0)+' KB';
async function filePanel(){const fp=$('#fp');if(fp.style.display!=='none'){fp.style.display='none';return}
  fp.style.display='block';fp.innerHTML='<span class=dim>加载中…</span>';
  FILES=(await (await api('/api/files')).json()).files;
  if(!FILES.length){fp.innerHTML='<b>文件管理</b> <span class=dim>没有已保存的文件</span>';return}
  const types={};for(const f of FILES){const t=f.mime||'未知';(types[t]=types[t]||{n:0,s:0}).n++;types[t].s+=f.stored}
  const tot=FILES.reduce((a,f)=>a+f.stored,0);
  fp.innerHTML='<b>文件管理</b> <span class=dim>共 '+FILES.length+' 个，占 '+fmtSz2(tot)+'</span><div style="margin:8px 0">大小：<select id=fsz><option value=0>全部大小</option><option value=1048576>大于 1MB</option><option value=5242880>大于 5MB</option><option value=10485760>大于 10MB</option><option value=20971520>大于 20MB</option></select></div><div>类型：'+Object.keys(types).sort().map(t=>'<label><input type=checkbox class=ft value="'+esc(t)+'" checked> '+esc(t)+' <span class=dim>('+types[t].n+'，'+fmtSz2(types[t].s)+')</span></label>').join('')+'</div><div style="margin-top:8px"><button id=fdel class=del>删除</button> <span id=fsum class=dim></span></div>';
  const pick=()=>{const min=+$('#fsz').value;const ts=new Set([...document.querySelectorAll('.ft:checked')].map(x=>x.value));return FILES.filter(f=>f.bytes>min&&ts.has(f.mime||'未知'))};
  const upd=()=>{const p=pick();$('#fsum').textContent='将删除 '+p.length+' 个，释放约 '+fmtSz2(p.reduce((a,f)=>a+f.stored,0));$('#fdel').disabled=!p.length};
  fp.onchange=upd;upd();
  $('#fdel').onclick=async()=>{const p=pick();if(!p.length||!confirm('删除 '+p.length+' 个文件？对话记录保留，只是查看时不再显示这些图片/文件。'))return;
    $('#fdel').disabled=true;$('#fdel').textContent='删除中…';
    await api('/api/files/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({keys:p.map(f=>f.k)})});
    fp.style.display='none';stats();filePanel()}}
$('#fm').onclick=filePanel;
$('#go').onclick=()=>{PAGE=1;if(location.hash)location.hash='';else list()};document.addEventListener('click',e=>{const r=e.target.closest('.msg>.role');if(r)r.parentElement.classList.toggle('fold')});
document.addEventListener('click',async e=>{const a=e.target.closest('a.dl');if(!a)return;e.preventDefault();const t=a.textContent;a.textContent='下载中…';try{const r=await fetch('/api/img/'+a.dataset.k);if(!r.ok)throw 0;const blob=await (await fetch(await r.text())).blob();const u=URL.createObjectURL(blob);const x=document.createElement('a');x.href=u;x.download=a.dataset.name;x.click();setTimeout(()=>URL.revokeObjectURL(u),10000);a.textContent=t}catch(err){a.textContent=t+'（已被清理）'}});onhashchange=route;route();stats();
</script>
`;

async function apiList(url, env) {
  const q = (url.searchParams.get("q") || "").trim();
  const date = url.searchParams.get("date");
  let size = parseInt(url.searchParams.get("size") || "20", 10);
  if (![10, 20, 30, 40, 50].includes(size)) size = 20;
  let page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
  let from = 0, to = Date.now() + 86400000;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) { from = Date.parse(date + "T00:00:00+08:00"); to = from + 86400000; }
  const list = shards(env);
  const where = "part=0 AND ts>=? AND ts<?" + (q ? " AND (token LIKE ? OR model LIKE ? OR id LIKE ? OR meta LIKE ?)" : "");
  const args = q ? [from, to, "%" + q + "%", "%" + q + "%", "%" + q + "%", "%" + q + "%"] : [from, to];
  // step 1: conversation keys only (cheap, no JSON parsing)
  const kres = await Promise.all(list.map((db) => db.prepare("SELECT COALESCE(conv, id) AS k, MAX(ts) AS ts FROM rec WHERE " + where + " GROUP BY k").bind(...args).all().catch(() => ({ results: [] }))));
  const km = new Map();
  for (const r of kres.flatMap((x) => x.results)) if (!km.has(r.k) || km.get(r.k) < r.ts) km.set(r.k, r.ts);
  const keys = Array.from(km.entries()).sort((a, b) => b[1] - a[1]).map((e) => e[0]);
  const total = keys.length, pages = Math.max(1, Math.ceil(total / size));
  if (page > pages) page = pages;
  const pk = keys.slice((page - 1) * size, page * size);
  const convs = new Map();
  for (const k of pk) convs.set(k, null);
  if (pk.length) {
    const sql = "SELECT id, ts, token, model, meta, conv, client FROM rec WHERE " + where + " AND COALESCE(conv, id) IN (" + pk.map(() => "?").join(",") + ") ORDER BY ts DESC";
    const res = await Promise.all(list.map((db) => db.prepare(sql).bind(...args, ...pk).all().catch(() => ({ results: [] }))));
    const rows = res.flatMap((r) => r.results).sort((a, b) => b.ts - a.ts);
    for (const r of rows) {
      let m = {};
      try { m = JSON.parse(r.meta); } catch (e) {}
      const key = r.conv || r.id;
      let c = convs.get(key);
      if (!c) { c = { conv: key, last: r.id, ts: r.ts, first: r.ts, token: r.token, model: r.model, client: r.client || "", title: m.title || m.last || "", lastQ: m.last || "", turns: 0, usd: 0, tokens: 0, errors: 0 }; convs.set(key, c); }
      c.turns++;
      c.first = r.ts;
      c.usd += (m.cost && Number(m.cost.usd)) || 0;
      c.tokens += ((m.usage && m.usage.promptTokens) || 0) + ((m.usage && m.usage.completionTokens) || 0);
      if (m.status && m.status !== 200) c.errors++;
      if (!c.title && m.title) c.title = m.title;
    }
  }
  const conf = await getKV(env, "conf", "14/1024");
  return json({ convs: Array.from(convs.values()).filter(Boolean), total: total, page: page, pages: pages, size: size, conf: conf });
}

async function apiConv(conv, env) {
  const res = await Promise.all(shards(env).map((db) => db.prepare("SELECT id, ts, model, meta FROM rec WHERE part=0 AND (conv=? OR id=?) ORDER BY ts").bind(conv, conv).all().catch(() => ({ results: [] }))));
  const rows = res.flatMap((r) => r.results).sort((a, b) => a.ts - b.ts).map((r) => { let m = {}; try { m = JSON.parse(r.meta); } catch (e) {} return { id: r.id, ts: r.ts, model: r.model, last: m.last || "", status: m.status, usage: m.usage, cost: m.cost, durationMs: m.durationMs }; });
  return json({ turns: rows });
}

async function apiStats(env) {
  const [days, mb] = (await getKV(env, "conf", "14/1024")).split("/").map(Number);
  const t = await totals(env);
  const cap = Math.min(mb * 1024 * 1024, shards(env).length * SHARD_LIMIT);
  return json({ used: t.rec + t.img, rec: t.rec, img: t.img, records: t.n, cap: cap, days: days, mb: mb, shards: shards(env).length, last: await getKV(env, "last_cleanup", "") });
}

async function apiRec(id, env) {
  const res = await Promise.all(shards(env).map((db) => db.prepare("SELECT part, parts, body FROM rec WHERE id=?").bind(id).all()));
  const rows = res.flatMap((r) => r.results).sort((a, b) => a.part - b.part);
  if (!rows.length) return json({ error: "not found" }, 404);
  return json({ body: rows.map((x) => x.body).join(""), truncated: rows.length < rows[0].parts || rows[0].part !== 0 });
}

// Saved files (images and other files) for the viewer's delete panel.
async function apiFiles(env) {
  const res = await Promise.all(shards(env).map((db) => db.batch([
    db.prepare("SELECT k, MAX(mime) AS mime, SUM(size) AS s, MIN(ts) AS t FROM blob GROUP BY k"),
    db.prepare("SELECT k, substr(data, 6, instr(substr(data, 1, 120), ';') - 6) AS mime, size AS s, ts AS t FROM img"),
  ]).catch(() => [{ results: [] }, { results: [] }])));
  const map = new Map();
  for (const pair of res) for (const r of pair) for (const x of r.results || []) {
    const bytes = parseInt(String(x.k).slice(1), 10) || 0;
    const o = map.get(x.k) || { k: x.k, mime: x.mime || "", bytes: bytes, stored: 0, t: x.t };
    o.stored += x.s || 0;
    map.set(x.k, o);
  }
  return json({ files: Array.from(map.values()) });
}

async function deleteFiles(req, env) {
  let keys = [];
  try { keys = (await req.json()).keys || []; } catch (e) {}
  keys = keys.filter((k) => typeof k === "string" && /^b\d{1,10}$/.test(k));
  for (let i = 0; i < keys.length; i += 50) {
    const part = keys.slice(i, i + 50), q = part.map(() => "?").join(",");
    await Promise.all(shards(env).map((db) => db.batch([
      db.prepare("DELETE FROM blob WHERE k IN (" + q + ")").bind(...part),
      db.prepare("DELETE FROM img WHERE k IN (" + q + ")").bind(...part),
    ])));
  }
  return json({ ok: true, deleted: keys.length });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return json({ ok: true, shards: shards(env).length });
    if (url.pathname === "/ingest" && req.method === "POST") return ingest(req, env);
    if (url.pathname === "/img" && req.method === "POST") return putImage(req, env);
    if (url.pathname === "/file" && req.method === "POST") { try { return await putFile(req, env, url); } catch (e) { return json({ error: String(e && e.message || e) }, 500); } }
    if (url.pathname === "/setup" && req.method === "POST") {
      if (!eq(req.headers.get("Authorization") || "", "Bearer " + env.INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);
      let filled = 0;
      for (const db of shards(env)) {
        await ensure(db);
        const rows = await db.prepare("SELECT id, body FROM rec WHERE part=0 AND client IS NULL LIMIT 100").all();
        for (const r of rows.results) { const c = detectClient(r.body || ""); if (c) { await db.prepare("UPDATE rec SET client=? WHERE id=?").bind(c, r.id).run(); filled++; } }
      }
      const rg = url.searchParams.get("regroup") ? await regroup(env) : null;
      if (url.searchParams.get("reclient")) for (const db of shards(env)) {
        const rows = await db.prepare("SELECT id, body FROM rec WHERE part=0 AND (client IS NULL OR client='Claude Desktop')").all();
        for (const r of rows.results) { const c = detectClient(r.body || ""); if (c) { await db.prepare("UPDATE rec SET client=? WHERE id=?").bind(c, r.id).run(); filled++; } }
      }
      return json({ ok: true, filled: filled, regroup: rg });
    }
    if (url.pathname === "/login") {
      if (req.method === "POST") {
        const f = await req.formData();
        const u = String(f.get("u") || ""), p = String(f.get("p") || "");
        const okU = eq(u, env.VIEW_USER || ""), okP = eq(p, env.VIEW_TOKEN);
        if (!env.VIEW_USER || !okU || !okP) return html(LOGIN, 401);
        return new Response(null, { status: 302, headers: { Location: "/", "Set-Cookie": "cv=" + encodeURIComponent(env.VIEW_TOKEN) + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000" } });
      }
      return html(LOGIN);
    }
    const authed = eq(cookie(req, "cv"), env.VIEW_TOKEN);
    if (url.pathname.startsWith("/v/")) return new Response(null, { status: 302, headers: { Location: "/#" + url.pathname.slice(3) } });
    if (!authed) return url.pathname.startsWith("/api/") ? json({ error: "unauthorized" }, 401) : new Response(null, { status: 302, headers: { Location: "/login" } });
    if (url.pathname === "/") return html(APP);
    if (url.pathname === "/api/list") return apiList(url, env);
    if (url.pathname.startsWith("/api/rec/")) return apiRec(decodeURIComponent(url.pathname.slice(9)), env);
    if (url.pathname.startsWith("/api/conv/")) return apiConv(decodeURIComponent(url.pathname.slice(10)), env);
    if (url.pathname.startsWith("/api/img/")) return getImage(url.pathname.slice(9), env);
    if (url.pathname === "/api/stats") return apiStats(env);
    if (url.pathname === "/api/files") return apiFiles(env);
    if (url.pathname === "/api/files/delete" && req.method === "POST") return deleteFiles(req, env);
    if (url.pathname === "/api/cleanup" && req.method === "POST") { await cleanup(env); return json({ ok: true, last: await getKV(env, "last_cleanup", "") }); }
    return new Response("not found", { status: 404 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};
