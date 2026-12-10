// POST /api/admin — commissioner tools. Every call must carry the commissioner code,
// which is checked here on the server (set COMMISH_CODE in Vercel's environment variables).
import { readEntry, writeEntry, deleteEntry, writeSettings, readSettings, cleanEntry, newId, publicEntry, safeEqual, send, readBody, clientIp, getStore, ensureSeeded } from "./_lib.js";

const MAX_FAILS = 10, WINDOW_SECONDS = 15*60;
export const config = { maxDuration: 60 };   // reading a roster screenshot with Claude can take 10–30 s

export default async function handler(req, res){
  if(req.method !== "POST") return send(res, 405, {error:"Use POST."});
  try{
    await ensureSeeded();
    const b = await readBody(req);
    const s = await getStore();
    const failKey = "fail:" + clientIp(req);
    const fails = Number(await s.get(failKey) || 0);
    if(fails >= MAX_FAILS) return send(res, 429, {error:"Too many wrong codes. Wait 15 minutes and try again."});
    const code = process.env.COMMISH_CODE || "1234";
    if(!b.code || !safeEqual(b.code, code)){
      const n = await s.incr(failKey); if(n === 1) await s.expire(failKey, WINDOW_SECONDS);
      return send(res, 401, {error:"That code isn't right. Try again."});
    }
    switch(b.action){
      case "verify": return send(res, 200, {ok:true});
      case "mergePicks": {      // the commissioner always sees everyone's merge picks, even before the deadline
        const { readEntries } = await import("./_lib.js");
        const all = await readEntries();
        return send(res, 200, {picks: Object.fromEntries(all.map(e=>[e.id, {merge:e.merge||null, swap:e.swap||null}]))});
      }
      case "flying": {
        const { getFlying } = await import("./_flying.js");   // loaded only here: it carries the airport list
        const data = await getFlying(s, { force: !!b.refresh });
        return send(res, 200, data);
      }
      case "roster": {
        const { readRoster } = await import("./_roster.js");
        return send(res, 200, await readRoster(b));
      }
      case "save": {
        const {entry, error} = cleanEntry(b.entry||{});
        if(error) return send(res, 400, {error});
        const existing = b.id ? await readEntry(String(b.id)) : null;
        const id = existing ? existing.id : newId();
        const saved = {...entry, tokenHash: existing?.tokenHash || null, createdAt: existing?.createdAt || new Date().toISOString(), updatedAt:new Date().toISOString(), enteredBy:"commissioner"};
        await writeEntry(id, saved);
        return send(res, existing?200:201, {entry: publicEntry({id, ...saved})});
      }
      case "delete": {
        if(!b.id) return send(res, 400, {error:"Choose an entry to remove."});
        await deleteEntry(String(b.id));
        return send(res, 200, {ok:true});
      }
      case "deadline": {
        const d = b.deadline;
        if(d !== null && (typeof d !== "string" || isNaN(Date.parse(d)))) return send(res, 400, {error:"That date and time isn't valid."});
        await writeSettings({...(await readSettings()), deadline: d, updatedAt: new Date().toISOString()});
        return send(res, 200, {deadline: d});
      }
      case "season": {          // which season everyone sees when they open the site (51-60)
        const n = Number(b.live);
        if(!Number.isInteger(n) || n < 51 || n > 60) return send(res, 400, {error:"Pick a season from 51 to 60."});
        const cur = await readSettings();
        // Before moving off Season 51 for the first time, keep a frozen copy of its entries.
        if((Number(cur.liveSeason)||51) === 51 && n !== 51 && !(await s.get("archive:51"))){
          const { readEntries } = await import("./_lib.js");
          await s.set("archive:51", JSON.stringify({savedAt: new Date().toISOString(), entries: await readEntries()}));
        }
        await writeSettings({...cur, liveSeason: n, updatedAt: new Date().toISOString()});
        return send(res, 200, {liveSeason: n});
      }
      case "theme": {           // two theme colours for a future season
        const n = Number(b.season), hex = /^#[0-9a-fA-F]{6}$/;
        if(!Number.isInteger(n) || n < 52 || n > 60) return send(res, 400, {error:"Theme colours are for Seasons 52 to 60."});
        if(!hex.test(b.a||"") || !hex.test(b.b||"")) return send(res, 400, {error:"Pick two colours."});
        const cur = await readSettings();
        const themes = {...(cur.themes||{}), [n]: {a: b.a.toUpperCase(), b: b.b.toUpperCase()}};
        await writeSettings({...cur, themes, updatedAt: new Date().toISOString()});
        return send(res, 200, {themes});
      }
      case "liveAdd": case "liveDel": case "liveFinish": case "liveClear": {     // finale live scoring
        const { readLive, writeLive, cleanLiveEvent } = await import("./_lib.js");
        const live = await readLive();
        if(b.action === "liveAdd"){
          const evs = (Array.isArray(b.events) ? b.events : []).slice(0, 20).map(cleanLiveEvent).filter(Boolean);
          if(!evs.length) return send(res, 400, {error:"Pick a castaway and a reason."});
          if(live.events.length + evs.length > 400) return send(res, 400, {error:"That's too many scoring entries."});
          live.events.push(...evs);
        } else if(b.action === "liveDel"){
          live.events = live.events.filter(e => e.id !== String(b.id||""));
        } else if(b.action === "liveClear"){
          live.events = []; live.finished = false; live.finishedAt = null;
        } else {
          live.finished = !!b.finished; live.finishedAt = live.finished ? new Date().toISOString() : null;
        }
        live.updatedAt = new Date().toISOString();
        await writeLive(live);
        return send(res, 200, {live});
      }
      case "mergePrompt": {
        const on = !!b.on;
        await writeSettings({...(await readSettings()), mergePrompt: on, updatedAt: new Date().toISOString()});
        return send(res, 200, {mergePrompt: on});
      }
      default: return send(res, 400, {error:"Unknown action."});
    }
  }catch(e){ send(res, e.status||500, {error: e.status ? e.message : "That didn't save. Try again."}); }
}
