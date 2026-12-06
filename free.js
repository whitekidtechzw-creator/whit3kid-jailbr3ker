"use strict";
/*
 * Free AI engine (no API key needed) — ported from the Whitekid Prime bot.
 * Starts several free public AI endpoints at once, staggers the rest, returns the first real answer
 * and cancels the others. Dead endpoints are parked for a few minutes. Same question twice = instant (cache).
 * Public free APIs can be slow or disappear at any time, so keyed providers (Gemini/Groq/OpenRouter) stay first.
 */
const { AsyncLocalStorage } = require("async_hooks");
const CTX = new AsyncLocalStorage();
const MAX_TIMEOUT = 14000, BURST = 3, STAGGER_MS = 700, BREAK_AFTER = 3, BREAK_MS = 4 * 60 * 1000;
const CACHE_MS = 5 * 60 * 1000, CACHE_MAX = 200;
const enc = encodeURIComponent;

async function http(url, { method = "GET", headers = {}, body, timeout = 20000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), Math.min(timeout, MAX_TIMEOUT));
  const outer = (CTX.getStore() || {}).signal;
  if (outer) { if (outer.aborted) ac.abort(); else outer.addEventListener("abort", () => ac.abort(), { once: true }); }
  try {
    const res = await fetch(url, { method, headers: { "user-agent": "Mozilla/5.0 (Whit3kidAI)", ...headers }, body, signal: ac.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const raw = await res.text();
    try { return JSON.parse(raw); } catch { return raw; }
  } finally { clearTimeout(t); }
}

const KEYS = ["result", "response", "message", "text", "answer", "output", "reply", "content", "data", "msg", "completion"];
function pickText(d, depth = 0) {
  if (d === null || d === undefined || depth > 4) return null;
  if (typeof d === "string") { const s = d.trim(); return s || null; }
  if (Array.isArray(d)) { for (const x of d) { const r = pickText(x, depth + 1); if (r) return r; } return null; }
  if (typeof d === "object") {
    if (d.status === false || d.success === false || d.error) return null;
    const c = d.choices && d.choices[0];
    if (c) { const r = pickText(c.message ? c.message.content : (c.text ?? (c.delta && c.delta.content)), depth + 1); if (r) return r; }
    for (const k of KEYS) if (k in d) { const r = pickText(d[k], depth + 1); if (r) return r; }
  }
  return null;
}
const BAD = /^(<!doctype|<html|<\?xml|error\b|invalid\b|unauthori[sz]ed|forbidden|not found|bad gateway|service unavailable|rate limit|too many requests|\{\s*"?error|ok$|success$|true$|false$|null$|undefined$)/i;
const good = s => typeof s === "string" && s.trim().length > 1 && !BAD.test(s.trim()) && !/^https?:\/\/\S+$/.test(s.trim());

// Providers. POST + messages endpoints first (they handle long code answers); GET endpoints get a trimmed prompt.
function providers(system, messages) {
  const last = messages[messages.length - 1].content;
  const flat = `${system}\n\n${messages.slice(-4).map(m => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`).join("\n")}`.slice(-1800);
  const chat = [{ role: "system", content: system }, ...messages];
  const json = { "content-type": "application/json" };
  const list = [
    ["pollinations openai", () => http("https://text.pollinations.ai/openai", { method: "POST", headers: json, body: JSON.stringify({ model: "openai", messages: chat, private: true }), timeout: 40000 })],
    ["pollinations qwen-coder", () => http("https://text.pollinations.ai/openai", { method: "POST", headers: json, body: JSON.stringify({ model: "qwen-coder", messages: chat, private: true }), timeout: 40000 })],
    ["hostify grok", () => http("https://api.hostify.indevs.in/api/ai/grok", { method: "POST", headers: json, body: JSON.stringify({ message: flat }), timeout: 30000 })],
    ["dreaded chatgpt4", () => http(`https://api.dreaded.site/api/chatgpt4?text=${enc(flat)}`, { timeout: 25000 })],
    ["dreaded gemini", () => http(`https://api.dreaded.site/api/gemini?text=${enc(flat)}`, { timeout: 25000 })],
    ["knight chat", () => http(`https://knightbotapi.stream/api/ai/chat?apikey=${process.env.KNIGHT_API_KEY || "knight"}&text=${enc(flat)}&query=${enc(flat)}`, { timeout: 30000 })],
    ["shizo gpt", () => http(`https://api.shizo.top/ai/gpt?apikey=shizo&query=${enc(flat)}`, { timeout: 30000 })],
    ["zell chatbot", () => http(`https://zellapi.autos/ai/chatbot?text=${enc(flat)}`, { timeout: 30000 })],
    ["vapis gemini", () => http(`https://vapis.my.id/api/gemini?q=${enc(flat)}`, { timeout: 30000 })],
    ["faa gemini", () => http(`https://api-faa.my.id/faa/gemini-ai?text=${enc(flat)}`, { timeout: 30000 })],
    ["hercai", () => http(`https://hercai.onrender.com/v3/hercai?question=${enc(flat)}`, { timeout: 30000 })],
    ["gifted gpt4o", () => http(`https://api.giftedtech.co.ke/api/ai/gpt4o?apikey=gifted&q=${enc(flat)}`, { timeout: 20000 })],
    ["nexray llama", () => http(`https://api.nexray.web.id/ai/llamacoder?model=qwen3-coder&prompt=${enc(flat)}`, { timeout: 30000 })],
    ["siputzx deepseek", () => http(`https://api.siputzx.my.id/api/ai/deepseek?text=${enc(flat)}`, { timeout: 25000 })],
    ["pollinations text", () => http(`https://text.pollinations.ai/${enc(last.slice(0, 1500))}?model=openai&system=${enc(system.slice(0, 400))}&private=true`, { timeout: 40000 })]
  ];
  if (process.env.PAXSENIX_API_KEY) list.unshift(["paxsenix gpt-4o", () => http("https://api.paxsenix.org/ai/gpt-4o", { method: "POST", headers: { ...json, Authorization: `Bearer ${process.env.PAXSENIX_API_KEY}` }, body: JSON.stringify({ message: flat }), timeout: 30000 })]);
  return list;
}

const HEALTH = new Map(), CACHE = new Map(), INFLIGHT = new Map();
const hp = n => HEALTH.get(n) || { fails: 0, until: 0 };
function mark(name, ok) {
  const h = hp(name);
  if (ok) { h.fails = 0; h.until = 0; } else if (++h.fails >= BREAK_AFTER) h.until = Date.now() + BREAK_MS;
  HEALTH.set(name, h);
}
function order(list) {
  const now = Date.now(), live = [], parked = [];
  for (const p of list) (hp(p[0]).until > now ? parked : live).push(p);
  return live.length ? live.concat(parked) : parked;
}

function race(list, deadline) {
  return new Promise(resolve => {
    const tried = [], ctrls = new Set(), t0 = Date.now();
    let next = 0, running = 0, done = false, timer = null;
    const finish = v => { if (done) return; done = true; clearTimeout(timer); for (const c of ctrls) c.abort(); resolve(v); };
    const launch = () => {
      if (done) return;
      clearTimeout(timer);
      if (next >= list.length || Date.now() - t0 > deadline) { if (!running) finish({ text: null, tried }); return; }
      const [name, run] = list[next++], ac = new AbortController();
      ctrls.add(ac); running++;
      CTX.run({ signal: ac.signal }, async () => run())
        .then(raw => {
          const text = pickText(raw);
          if (good(text)) { mark(name, true); finish({ text: text.trim(), engine: name, tried }); }
          else { mark(name, false); tried.push(name + ": empty"); }
        })
        .catch(e => { if (done) return; mark(name, false); tried.push(`${name}: ${e.name === "AbortError" ? "timeout" : e.message}`); })
        .finally(() => { ctrls.delete(ac); running--; if (!done) launch(); });
      if (next < BURST) launch(); else timer = setTimeout(launch, STAGGER_MS);
    };
    launch();
    const hard = setTimeout(() => finish({ text: null, tried }), deadline + 2000); if (hard.unref) hard.unref();
  });
}

// ask(system, messages) -> { text, engine } | null.  messages = [{role:"user"|"assistant", content}]
async function ask(system, messages, { deadline = 30000 } = {}) {
  const key = system + "\u0001" + messages.map(m => m.role[0] + m.content).join("\u0002");
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.value, engine: hit.value.engine + " (cached)" };
  if (INFLIGHT.has(key)) return INFLIGHT.get(key);
  const job = (async () => {
    const r = await race(order(providers(system, messages)), deadline);
    if (!r.text) { console.error("[free] all endpoints failed →", r.tried.join(" | ")); return null; }
    const value = { text: r.text, engine: r.engine };
    if (CACHE.size >= CACHE_MAX) CACHE.delete(CACHE.keys().next().value);
    CACHE.set(key, { at: Date.now(), value });
    return value;
  })().finally(() => INFLIGHT.delete(key));
  INFLIGHT.set(key, job);
  return job;
}

module.exports = { ask, pickText, good, health: () => Object.fromEntries(HEALTH) };
