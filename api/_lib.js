// Shared helpers for the pool API. Files starting with "_" are not exposed as routes on Vercel.
import crypto from "node:crypto";

/* ---- Pool settings the server enforces. Keep in sync with POOL in index.html. ---- */
export const MERGED = true;       // merge bonus picks (and the one-time swap) are open
/* Castaways out of the game, for the merge-pick rules (keep in sync with the eliminations in index.html). */
export const MERGE_CLOSE = "2026-11-12T00:59:00Z";   // merge picks close Wed Nov 11, 7:59 pm Eastern (EST)
export const OUT = ["aaliyah","ana","patt","rob","jenna","alexis","linnea","ori","brady","kilby","kristin","lewis","maggie","carter","cristian","an","mike","jelly"];
export const PICKS_OPEN = true;   // set to false to close the draft regardless of the deadline

export const TRIBE = {
  aaliyah:"Toka", an:"Toka", jelly:"Toka", brady:"Toka", kilby:"Toka", devin:"Toka",
  jenna:"Toka", lewis:"Toka", maggie:"Toka", mike:"Toka", patt:"Toka",
  alexis:"Savu", ana:"Savu", carter:"Savu", cristian:"Savu", eric:"Savu",
  kristin:"Savu", linnea:"Savu", ori:"Savu", rob:"Savu", sharonda:"Savu"
};

/* ---- Storage: Upstash Redis (via Vercel Marketplace), or memory for local tests ---- */
let store;
export async function getStore(){
  if(store) return store;
  if(process.env.MEMORY_STORE === "1"){
    const kv = new Map(), hashes = new Map();
    store = {
      async get(k){ return kv.has(k) ? kv.get(k) : null; },
      async set(k,v){ kv.set(k,v); },
      async incr(k){ const n=(kv.get(k)||0)+1; kv.set(k,n); return n; },
      async expire(){},
      async hgetall(h){ const m=hashes.get(h); return m && m.size ? Object.fromEntries(m) : null; },
      async hget(h,f){ return hashes.get(h)?.get(f) ?? null; },
      async hset(h,obj){ if(!hashes.has(h)) hashes.set(h,new Map()); for(const [k,v] of Object.entries(obj)) hashes.get(h).set(k,v); },
      async hdel(h,f){ hashes.get(h)?.delete(f); }
    };
    return store;
  }
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if(!url || !token) throw Object.assign(new Error("Database is not connected. Add Upstash Redis to this Vercel project."), {status:503});
  const { Redis } = await import("@upstash/redis");
  store = new Redis({ url, token });
  return store;
}

const parse = v => typeof v === "string" ? JSON.parse(v) : v;

/* First run: bring over the picks entered on the Claude version. Runs once, ever. */
export async function ensureSeeded(){
  const s = await getStore();
  if(await s.get("seeded")) return;
  const { SEED_ENTRIES, SEED_DEADLINE } = await import("./_seed.js");
  const now = new Date().toISOString();
  const existing = await s.hgetall("entries") || {};
  const fields = {};
  for(const e of SEED_ENTRIES){
    if(existing[e.id]) continue;
    const {id, ...rest} = e;
    fields[id] = JSON.stringify({...rest, merge:null, tokenHash:null, createdAt:now, updatedAt:now, enteredBy:"commissioner"});
  }
  if(Object.keys(fields).length) await s.hset("entries", fields);
  if(!(await s.get("settings"))) await s.set("settings", JSON.stringify({deadline: SEED_DEADLINE, updatedAt: now}));
  await s.set("seeded", "1");
}

export async function readEntries(){
  const s = await getStore();
  const all = await s.hgetall("entries") || {};
  return Object.entries(all).map(([id,v])=>({id, ...parse(v)}));
}
export async function readEntry(id){
  const s = await getStore();
  const v = await s.hget("entries", id);
  return v ? {id, ...parse(v)} : null;
}
export async function writeEntry(id, entry){
  const s = await getStore();
  await s.hset("entries", {[id]: JSON.stringify(entry)});
}
export async function deleteEntry(id){ const s = await getStore(); await s.hdel("entries", id); }

export async function readSettings(){
  const s = await getStore();
  const v = await s.get("settings");
  return v ? parse(v) : {deadline:null};
}
export async function writeSettings(obj){ const s = await getStore(); await s.set("settings", JSON.stringify(obj)); }

/* Live scoring for the Season 51 finale: a list of scoring events the commissioner taps in while watching. */
const LIVE_KEY = "live:51:13";
export async function readLive(){
  const s = await getStore();
  const v = await s.get(LIVE_KEY);
  const o = v ? parse(v) : null;
  return o && Array.isArray(o.events) ? o : {events:[], finished:false};
}
export async function writeLive(obj){ const s = await getStore(); await s.set(LIVE_KEY, JSON.stringify(obj)); }
export function cleanLiveEvent(x){
  const c = String(x?.c||""), l = String(x?.l||"").trim().slice(0,140), p = Number(x?.p);
  if(!/^[a-z]{2,14}$/.test(c)) return null;
  if(!l || !Number.isInteger(p) || p < -50 || p > 50) return null;
  return {id: Math.random().toString(36).slice(2,10) + Date.now().toString(36), c, l, p, t: new Date().toISOString(), ...(x.k ? {k: String(x.k).slice(0,12)} : {})};
}

export function picksLocked(settings){
  if(!PICKS_OPEN) return true;
  return !!(settings.deadline && Date.now() >= Date.parse(settings.deadline));
}

/* Public view of an entry: never expose the edit-token hash. */
export const mergeClosed = () => Date.now() >= Date.parse(MERGE_CLOSE);
/* Merge picks and swaps stay private until the merge deadline: before it, public data only says whether a team has locked one in. */
export const publicEntry = (e, reveal = true) => ({id:e.id, name:e.name, toka:e.toka, savu:e.savu, mvp:e.mvp,
  merge: reveal ? (e.merge||null) : null, swap: reveal ? (e.swap||null) : null,
  ...(reveal ? {} : {mergeLocked: !!(e.merge || e.swap)}), updatedAt:e.updatedAt});

/* Validate a submitted Fantasy Tribe. Returns {entry} or {error}. */
export function cleanEntry(b){
  const name = typeof b.name === "string" ? b.name.trim().replace(/\s+/g," ").slice(0,40) : "";
  if(!name) return {error:"Enter a name."};
  const ids = (arr, tribe) => Array.isArray(arr) ? [...new Set(arr.filter(id => TRIBE[id] === tribe))] : [];
  const toka = ids(b.toka, "Toka"), savu = ids(b.savu, "Savu");
  if(toka.length !== 4) return {error:"Pick exactly four Toka castaways."};
  if(savu.length !== 4) return {error:"Pick exactly four Savu castaways."};
  const eight = [...toka, ...savu];
  if(!eight.includes(b.mvp)) return {error:"Choose your MVP from your eight castaways."};
  let merge = null, swap = null;
  if(b.merge){
    if(!MERGED) return {error:"Merge picks open after the tribes merge."};
    if(!TRIBE[b.merge] || eight.includes(b.merge)) return {error:"Your merge pick must be a castaway who isn't already on your team."};
    merge = b.merge;
  }
  if(b.swap && (b.swap.out || b.swap.in)){
    const o = b.swap.out, n = b.swap.in;
    if(!MERGED) return {error:"Swaps open after the tribes merge."};
    if(!eight.includes(o)) return {error:"The castaway being swapped out has to be one of the eight."};
    if(o === b.mvp) return {error:"The MVP can't be swapped out."};
    if(!TRIBE[n] || eight.includes(n) || n === merge) return {error:"The swapped-in castaway can't already be on the team."};
    swap = {out:o, in:n};
  }
  return {entry:{name, toka, savu, mvp:b.mvp, merge, swap}};
}

/* The one-time merge choice a member makes themselves on the Submit page:
   a 9th castaway, or (only if all eight are still in the game) a swap of one of the eight. */
const firstName = n => String(n||"").trim().toLowerCase().replace(/[^a-z\s'-]/g,"").split(/\s+/)[0] || "";
export function findByName(entries, name){
  const full = String(name||"").trim().toLowerCase().replace(/\s+/g," ");
  const exact = entries.filter(e=>String(e.name).trim().toLowerCase().replace(/\s+/g," ")===full);
  if(exact.length) return exact;
  return entries.filter(e=>firstName(e.name)===firstName(name));
}
export function mergeChoice(entry, b){
  if(!MERGED) return {error:"Merge picks aren't open yet."};
  if(Date.now() >= Date.parse(MERGE_CLOSE)) return {error:"Merge picks closed Nov 11 at 7:59 pm ET. Ask the commissioner if yours needs fixing.", status:409};
  if(entry.merge || entry.swap) return {error:"This team's merge pick is already locked in. Ask the commissioner if it needs to change.", status:409};
  const eight = [...entry.toka, ...entry.savu];
  const alive = id => TRIBE[id] && !OUT.includes(id);
  if(eight.every(alive)){
    const o = b.swapOut, n = b.swapIn;
    if(!o || !n) return {error:"All eight of your castaways are still in, so you can swap one out instead of adding a ninth."};
    if(!eight.includes(o)) return {error:"Choose one of your eight to swap out."};
    if(o === entry.mvp) return {error:"Your MVP can't be swapped out."};
    if(!alive(n) || eight.includes(n)) return {error:"Choose a castaway still in the game who isn't already on your team."};
    return {set:{swap:{out:o, in:n}}};
  }
  const m = b.merge;
  if(!m || !alive(m) || eight.includes(m)) return {error:"Choose a castaway still in the game who isn't already on your team."};
  return {set:{merge:m}};
}

export const newId = () => "e_" + crypto.randomBytes(9).toString("base64url");
export const newToken = () => crypto.randomBytes(18).toString("base64url");
export const hash = t => crypto.createHash("sha256").update(String(t)).digest("hex");
export function safeEqual(a, b){
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function send(res, status, body){
  res.setHeader("Content-Type","application/json");
  res.setHeader("Cache-Control","no-store");
  res.statusCode = status; res.end(JSON.stringify(body));
}
export async function readBody(req){
  if(req.body && typeof req.body === "object") return req.body;
  if(typeof req.body === "string"){ try{ return JSON.parse(req.body); }catch{ return {}; } }
  const chunks=[]; for await (const c of req) chunks.push(c);
  try{ return JSON.parse(Buffer.concat(chunks).toString("utf8")||"{}"); }catch{ return {}; }
}
export const clientIp = req => String(req.headers["x-forwarded-for"]||"").split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
