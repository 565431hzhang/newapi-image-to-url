// convlog: stores New API conversation records sent by the conversation-log
// plugin in D1, spread over the DB0..DBn bindings, and serves a viewer.
const SHARD_LIMIT = 470 * 1024 * 1024; // free D1: 500 MB per database
const DAY_OPTS = [0, 7, 14, 21, 28];
const MB_OPTS = [256, 512, 1024, 2048];
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS rec (id TEXT NOT NULL, part INTEGER NOT NULL, parts INTEGER NOT NULL, ts INTEGER NOT NULL, token TEXT, model TEXT, meta TEXT, body TEXT, size INTEGER NOT NULL, PRIMARY KEY (id, part))",
  "CREATE INDEX IF NOT EXISTS rec_ts ON rec (ts)",
  "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)",
];

function shards(env) {
  const list = [];
  for (let i = 0; env["DB" + i]; i++) list.push(env["DB" + i]);
  return list;
}

async function ensure(db) {
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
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

async function ingest(req, env) {
  const auth = req.headers.get("Authorization") || "";
  if (!eq(auth, "Bearer " + env.INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);
  const id = req.headers.get("X-Id") || "";
  const part = parseInt(req.headers.get("X-Part") || "0", 10);
  const parts = parseInt(req.headers.get("X-Parts") || "1", 10);
  if (!/^\d{8}-\d{6}-[0-9a-f]{8,32}$/.test(id) || !(part >= 0 && part < 8) || !(parts >= 1 && parts <= 8)) return json({ error: "bad id" }, 400);
  const body = await req.text();
  let meta = null, ts = Date.now(), token = "", model = "";
  if (part === 0) {
    try {
      meta = decodeURIComponent(req.headers.get("X-Meta") || "{}");
      const m = JSON.parse(meta);
      ts = Number(m.startedAt) || ts;
      token = (m.token && m.token.name) || "";
      model = m.model || "";
    } catch (e) { meta = "{}"; }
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
  const r = await db.prepare("INSERT OR REPLACE INTO rec (id,part,parts,ts,token,model,meta,body,size) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind(id, part, parts, ts, token, model, meta, body, new TextEncoder().encode(body).length + (meta ? meta.length : 0)).run();
  const sizeAfter = r.meta && r.meta.size_after;
  if (sizeAfter && sizeAfter > SHARD_LIMIT && list.length > 1) await rotate(env, list, idx);
  return json({ ok: true, shard: idx });
}

// Moves writing to the next shard; whatever that shard still holds is the
// oldest data, so it is cleared first.
async function rotate(env, list, idx) {
  const next = (idx + 1) % list.length;
  await list[next].prepare("DELETE FROM rec").run();
  await setKV(env, "cur", next);
}

async function cleanup(env) {
  const list = shards(env);
  const [days, mb] = (await getKV(env, "conf", "14/1024")).split("/").map(Number);
  if (days > 0) {
    const cutoff = Date.now() - days * 86400000;
    for (const db of list) await db.prepare("DELETE FROM rec WHERE ts < ?").bind(cutoff).run();
  }
  // Size cap: drop the oldest records until the total fits.
  const cap = Math.min(mb * 1024 * 1024, list.length * SHARD_LIMIT);
  const sums = await Promise.all(list.map((db) => db.prepare("SELECT COALESCE(SUM(size),0) AS s FROM rec").first()));
  let total = sums.reduce((a, r) => a + (r ? r.s : 0), 0);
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
    await db.prepare("DELETE FROM rec WHERE ts <= ?").bind(upto).run();
    total -= drop;
  }
  await setKV(env, "last_cleanup", new Date().toISOString() + " total=" + total + " cap=" + cap);
}

const LOGIN = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>convlog</title>
<style>body{font:16px system-ui;background:#0b1020;color:#e8ecf5;display:flex;min-height:90vh;align-items:center;justify-content:center}form{display:flex;gap:8px}input,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #334;background:#141a30;color:inherit}</style>
<form method=post action=/login><input type=password name=p placeholder="查看密码" autofocus><button>进入</button></form>`;

const APP = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>对话记录</title>
<style>
body{font:15px/1.5 system-ui,-apple-system,"PingFang SC",sans-serif;margin:0;background:#0b1020;color:#e8ecf5}
header{position:sticky;top:0;background:#0b1020ee;padding:10px 14px;border-bottom:1px solid #223;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
input,select,button{font:inherit;padding:6px 10px;border-radius:8px;border:1px solid #334;background:#141a30;color:inherit}
main{padding:12px 14px;max-width:1000px;margin:auto}
.row{padding:10px;border:1px solid #223;border-radius:10px;margin:8px 0;cursor:pointer}.row:hover{background:#141a30}
.dim{color:#8a93ad;font-size:13px}.msg{border-left:3px solid #445;padding:6px 10px;margin:10px 0;white-space:pre-wrap;word-break:break-word}
.user{border-color:#4f8cff}.assistant,.model{border-color:#3ecf8e}.system,.developer{border-color:#f5a524}.tool{border-color:#b07cff}
.role{font-size:12px;color:#8a93ad;text-transform:uppercase}img{max-width:100%;max-height:360px;border-radius:6px}
pre{white-space:pre-wrap;word-break:break-word;background:#141a30;padding:8px;border-radius:8px;font-size:12px}
details{margin:8px 0}a{color:#7aa7ff}
</style>
<header><b>对话记录</b><input id=q placeholder="令牌 / 模型 / 记录号" size=18><input id=d type=date><button id=go>查询</button><span class=dim id=st></span></header>
<main id=m></main>
<script>
const $=s=>document.querySelector(s),m=$('#m');
const esc=s=>String(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
function fmtTs(t){const d=new Date(t);return d.toLocaleString('zh-CN',{hour12:false})}
async function list(){
  const p=new URLSearchParams();if($('#q').value)p.set('q',$('#q').value);if($('#d').value)p.set('date',$('#d').value);
  const r=await fetch('/api/list?'+p);if(r.status==401)return location='/login';const j=await r.json();
  $('#st').textContent=j.stat||'';
  m.innerHTML=j.items.length?'':'<p class=dim>没有记录</p>';
  for(const it of j.items){const e=document.createElement('div');e.className='row';
    const u=it.meta.usage||{};const c=it.meta.cost||{};
    e.innerHTML='<div><b>'+esc(it.model)+'</b> · '+esc(it.token)+' <span class=dim>'+fmtTs(it.ts)+'</span></div><div class=dim>'+esc(it.id)+' · '+(u.promptTokens??'-')+' / '+(u.completionTokens??'-')+' tok · $'+(c.usd!=null?(+c.usd).toFixed(4):'-')+' · '+((it.meta.durationMs||0)/1000).toFixed(1)+'s'+(it.meta.status&&it.meta.status!=200?' · <span style=color:#ff6b6b>'+it.meta.status+'</span>':'')+'</div>';
    e.onclick=()=>{location.hash=it.id};m.appendChild(e)}
}
function partHTML(p){
  if(typeof p==='string')return esc(p);
  if(!p||typeof p!=='object')return esc(JSON.stringify(p));
  const t=p.type;
  if(typeof p.text==='string'&&(!t||/text/.test(t)))return esc(p.text);
  const img=p.image_url?.url||p.image_url||(p.source?.type==='base64'?'data:'+p.source.media_type+';base64,'+p.source.data:p.source?.url)||(p.inlineData?'data:'+p.inlineData.mimeType+';base64,'+p.inlineData.data:null)||p.fileData?.fileUri;
  if(img&&typeof img==='string')return '<img loading=lazy src="'+esc(img)+'">';
  if(t==='tool_result'||t==='function_call_output')return '<div class=role>tool result</div>'+contentHTML(p.content??p.output);
  if(t==='thinking'&&p.thinking)return '<details><summary class=dim>thinking</summary>'+esc(p.thinking)+'</details>';
  return '<pre>'+esc(JSON.stringify(p,null,1))+'</pre>';
}
function contentHTML(c){if(c==null)return '';if(typeof c==='string')return esc(c);if(Array.isArray(c))return c.map(partHTML).join('\\n');return partHTML(c)}
function msgHTML(role,c,extra){return '<div class="msg '+esc(role)+'"><div class=role>'+esc(role)+'</div>'+contentHTML(c)+(extra?'<pre>'+esc(extra)+'</pre>':'')+'</div>'}
function requestHTML(b){
  if(!b)return '<p class=dim>请求体不是 JSON</p>';let h='';
  if(b.system)h+=msgHTML('system',b.system);
  if(b.instructions)h+=msgHTML('system',b.instructions);
  if(b.systemInstruction||b.system_instruction)h+=msgHTML('system',(b.systemInstruction||b.system_instruction).parts);
  for(const x of b.messages||[])h+=msgHTML(x.role,x.content,x.tool_calls?JSON.stringify(x.tool_calls,null,1):'');
  if(typeof b.input==='string')h+=msgHTML('user',b.input);
  else for(const x of (Array.isArray(b.input)?b.input:[])){
    if(x.type==='function_call')h+=msgHTML('assistant','',x.name+' '+x.arguments);
    else if(x.type==='function_call_output')h+=msgHTML('tool',x.output);
    else if(x.type==='reasoning')h+='<details><summary class=dim>reasoning</summary><pre>'+esc(JSON.stringify(x.summary||x,null,1))+'</pre></details>';
    else h+=msgHTML(x.role||x.type,x.content??x.text??x);
  }
  for(const x of b.contents||[])h+=msgHTML(x.role||'user',x.parts);
  if(b.prompt)h+=msgHTML('user',b.prompt);
  return h;
}
function replyText(res){
  if(!res)return {text:'',think:''};let text='',think='',tools=[];
  const take=d=>{if(!d||typeof d!=='object')return;
    for(const ch of d.choices||[]){const x=ch.delta||ch.message||{};if(x.content)text+=typeof x.content==='string'?x.content:'';if(x.reasoning_content)think+=x.reasoning_content;if(x.reasoning)think+=x.reasoning;if(x.tool_calls)tools.push(x.tool_calls)}
    if(d.type==='response.output_text.delta')text+=d.delta||'';
    if(/reasoning.*delta/.test(d.type||'')&&typeof d.delta==='string')think+=d.delta;
    if(d.type==='response.output_item.done'&&d.item&&/call/.test(d.item.type))tools.push(d.item);
    if(d.type==='content_block_delta'){const x=d.delta||{};if(x.text)text+=x.text;if(x.thinking)think+=x.thinking;if(x.partial_json)text+='';}
    if(d.type==='content_block_start'&&d.content_block?.type==='tool_use')tools.push(d.content_block);
    for(const c of d.candidates||[])for(const p of c.content?.parts||[]){if(p.thought)think+=p.text||'';else if(p.text)text+=p.text;if(p.functionCall)tools.push(p.functionCall)}
    if(Array.isArray(d.content))for(const p of d.content){if(p.type==='text')text+=p.text;if(p.type==='thinking')think+=p.thinking;if(p.type==='tool_use')tools.push(p)}
    if(Array.isArray(d.output))for(const o of d.output){if(o.type==='message')for(const p of o.content||[])text+=p.text||'';else if(/call/.test(o.type))tools.push(o)}
  };
  if(res.events)for(const e of res.events)take(e.data);else take(res.body);
  return {text,think,tools};
}
async function show(id){
  m.innerHTML='<p class=dim>加载中…</p>';
  const r=await fetch('/api/rec/'+encodeURIComponent(id));if(r.status==401)return location='/login';
  if(!r.ok){m.innerHTML='<p>找不到记录（可能已被清理）</p>';return}
  const j=await r.json();let rec;
  try{rec=JSON.parse(j.body)}catch(e){m.innerHTML='<p class=dim>记录被截断，显示原文</p><pre>'+esc(j.body)+'</pre>';return}
  const meta=rec.meta||{},u=meta.usage||{};
  let h='<p><a href="#">← 返回</a></p><h3>'+esc(meta.model)+' <span class=dim>'+esc(id)+'</span></h3><p class=dim>'+fmtTs(meta.startedAt)+' · '+esc(meta.token?.name)+' · 渠道 '+esc(meta.channel?.id)+' · '+(u.promptTokens??'-')+' / '+(u.completionTokens??'-')+' tok · $'+(meta.cost?.usd??'-')+' · 首字 '+((meta.firstResponseMs||0)/1000).toFixed(1)+'s · 总 '+((meta.durationMs||0)/1000).toFixed(1)+'s'+(j.truncated?' · <b>已截断</b>':'')+'</p>';
  if(rec.error)h+='<pre>'+esc(JSON.stringify(rec.error,null,1))+'</pre>';
  h+='<h4>请求</h4>'+requestHTML(rec.request);
  const rt=replyText(rec.response);
  h+='<h4>回复</h4>';
  if(rt.think)h+='<details><summary class=dim>思考过程</summary><div class=msg>'+esc(rt.think)+'</div></details>';
  h+=msgHTML('assistant',rt.text,rt.tools&&rt.tools.length?JSON.stringify(rt.tools,null,1):'');
  h+='<details><summary class=dim>原始 JSON</summary><pre>'+esc(j.body.slice(0,400000))+'</pre></details>';
  m.innerHTML=h;scrollTo(0,0);
}
function route(){location.hash.length>1?show(location.hash.slice(1)):list()}
$('#go').onclick=()=>{location.hash='';list()};onhashchange=route;route();
</script>`;

async function apiList(url, env) {
  const q = (url.searchParams.get("q") || "").trim();
  const date = url.searchParams.get("date");
  let from = 0, to = Date.now() + 86400000;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) { from = Date.parse(date + "T00:00:00+08:00"); to = from + 86400000; }
  const list = shards(env);
  const sql = "SELECT id, ts, token, model, meta FROM rec WHERE part=0 AND ts>=? AND ts<?" + (q ? " AND (token LIKE ? OR model LIKE ? OR id LIKE ?)" : "") + " ORDER BY ts DESC LIMIT 100";
  const args = q ? [from, to, "%" + q + "%", "%" + q + "%", "%" + q + "%"] : [from, to];
  const res = await Promise.all(list.map((db) => db.prepare(sql).bind(...args).all().catch(() => ({ results: [] }))));
  const items = res.flatMap((r) => r.results).sort((a, b) => b.ts - a.ts).slice(0, 100)
    .map((r) => { let meta = {}; try { meta = JSON.parse(r.meta); } catch (e) {} return { id: r.id, ts: r.ts, token: r.token, model: r.model, meta: meta }; });
  const conf = await getKV(env, "conf", "14/1024");
  const [d, mb] = conf.split("/");
  return json({ items, stat: "保留 " + (d === "0" ? "不限天数" : d + " 天") + " / " + (mb >= 1024 ? mb / 1024 + " GB" : mb + " MB") + " · " + list.length + " 个库（设置在下一次请求时同步）" });
}

async function apiRec(id, env) {
  const res = await Promise.all(shards(env).map((db) => db.prepare("SELECT part, parts, body FROM rec WHERE id=?").bind(id).all()));
  const rows = res.flatMap((r) => r.results).sort((a, b) => a.part - b.part);
  if (!rows.length) return json({ error: "not found" }, 404);
  return json({ body: rows.map((x) => x.body).join(""), truncated: rows.length < rows[0].parts || rows[0].part !== 0 });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return json({ ok: true, shards: shards(env).length });
    if (url.pathname === "/ingest" && req.method === "POST") return ingest(req, env);
    if (url.pathname === "/setup" && req.method === "POST") {
      if (!eq(req.headers.get("Authorization") || "", "Bearer " + env.INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);
      for (const db of shards(env)) await ensure(db);
      return json({ ok: true });
    }
    if (url.pathname === "/login") {
      if (req.method === "POST") {
        const p = (await req.formData()).get("p") || "";
        if (!eq(String(p), env.VIEW_TOKEN)) return html(LOGIN, 401);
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
    if (url.pathname === "/api/cleanup" && req.method === "POST") { await cleanup(env); return json({ ok: true, last: await getKV(env, "last_cleanup", "") }); }
    return new Response("not found", { status: 404 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};
