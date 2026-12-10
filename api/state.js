// GET /api/state — everything the public pages need: entries (no secrets) and the pick deadline.
import { readLive, readEntries, readSettings, publicEntry, mergeClosed, picksLocked, MERGED, send, ensureSeeded } from "./_lib.js";

export default async function handler(req, res){
  if(req.method !== "GET") return send(res, 405, {error:"Use GET."});
  try{
    await ensureSeeded();
    const [entries, settings, live] = await Promise.all([readEntries(), readSettings(), readLive()]);
    send(res, 200, {entries: entries.map(e=>publicEntry(e, mergeClosed())), deadline: settings.deadline||null, locked: picksLocked(settings), merged: MERGED, mergePrompt: !!settings.mergePrompt, liveSeason: Number(settings.liveSeason)||51, themes: settings.themes||{}, live});
  }catch(e){ send(res, e.status||500, {error: e.status ? e.message : "The pool database couldn't be read."}); }
}
