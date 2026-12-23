"use strict";

const fs = require("node:fs");
const { source, profile, choose } = require("./track-dj");
const { parseTimelineQueueContext, parseCurrentQueueContext } = require("./plex-queue");

function readProfiles(filename) {
  if (!filename || !fs.existsSync(filename)) return new Map();
  const rows = JSON.parse(fs.readFileSync(filename,"utf8"));
  return new Map(rows.map(row => [String(row.key),row]));
}

async function catalog(get, verified) {
  const playlists = (await get("/playlists")).Metadata || [];
  const songs = new Map();
  for (const list of playlists) {
    const pool = source(list.title);
    if (!pool || list.playlistType !== "audio" || !/^\d+$/.test(list.ratingKey)) continue;
    const visited = new Set();
    let offset = 0;
    while (true) {
      const page = await get("/playlists/" + list.ratingKey + "/items", {
        "X-Plex-Container-Start":offset, "X-Plex-Container-Size":500,
      });
      const items = page.Metadata || [];
      if (!items.length) break;
      const first = String(items[0].playlistItemID || items[0].ratingKey);
      if (visited.has(first)) throw Error("repeated_page");
      visited.add(first);
      for (const track of items) {
        const song = profile(track,pool,verified);
        if (song) songs.set(song.key,song);
      }
      offset += items.length;
      if (offset >= Number(page.totalSize ?? list.leafCount ?? offset)) break;
    }
  }
  return songs;
}

// A window ending at the playing item is only safe if Plex confirms the absolute tail.
function cursor(queue, ctx) {
  const entries = queue.Metadata;
  if (!Array.isArray(entries) || String(queue.playQueueID) !== ctx.queueId) return null;
  const selected = String(queue.playQueueSelectedItemID || "");
  const id = ctx.itemId || selected;
  if (!/^\d+$/.test(id) || (selected && selected !== id)) return null;
  const index = entries.findIndex(item => String(item.playQueueItemID) === id);
  if (index < 0 || String(entries[index].ratingKey) !== ctx.ratingKey) return null;
  const total = Number(queue.playQueueTotalCount ?? queue.totalSize);
  const position = queue.playQueueSelectedItemOffset == null ? Number(queue.offset ?? 0) + index :
    Number(queue.playQueueSelectedItemOffset);
  const tail = index === entries.length-1 && Number.isSafeInteger(total) && total > 0 && position === total-1;
  return { id, tail, version:String(queue.playQueueVersion ?? ""), count:total };
}

function createPlexDJ({ base, player, target, token, profiles, getRecords, pick, fetchImpl = fetch, clock = Date.now }) {
  const headers = { "X-Plex-Token":token, "X-Plex-Client-Identifier":"rsvp-radio" };
  const status = { state:"waiting", size:0, matched:0, method:"", refresh:"" };
  let songs = new Map(), history = [], skips = 0, current = "", lastWrite = "";
  let expires = 0, nextCheck = 0, busy = false, observed = "", epoch = 0;
  const state = name => { status.state = name; };

  async function request(host, path, params, method = "GET", json = false) {
    const url = new URL(path,host);
    for (const [k,v] of Object.entries(params)) url.searchParams.set(k,v);
    const response = await fetchImpl(url, {
      headers:{ ...headers, Accept:json ? "application/json" : "application/xml" },
      signal:AbortSignal.timeout(5000), redirect:"error", method,
    });
    if (!response.ok) throw Error("plex_http_" + response.status);
    return json ? (await response.json()).MediaContainer : response.text();
  }
  const get = (path,params = {}) => request(base,path,params,"GET",true);
  const local = (path,params) => request(player,path,{
    ...params, commandID:clock(), "X-Plex-Target-Client-Identifier":target, "X-Plex-Client-Identifier":"rsvp-radio",
  });

  async function active(key) {
    const xml = await local("/player/timeline/poll",{wait:0});
    const music = xml.match(/<Timeline\b[^>]*\btype="music"[^>]*>/i)?.[0] || "";
    if (!/\bstate="playing"/i.test(music) || music.match(/\bratingKey="(\d+)"/)?.[1] !== key) return null;
    const ctx = parseTimelineQueueContext(xml) ||
      parseCurrentQueueContext(await request(base,"/status/sessions",{}),target);
    return ctx?.ratingKey === key ? ctx : null;
  }

  async function snapshot(key) {
    const ctx = await active(key);
    if (!ctx) return null;
    const q = await get("/playQueues/"+ctx.queueId,{window:4,...(ctx.itemId ? {center:ctx.itemId} : {})});
    const item = cursor(q,ctx);
    if (!item) return null;
    return { ...item, queue:ctx.queueId, occurrence:ctx.queueId + "/" + item.id };
  }

  async function fill(key, mode, valid) {
    if (!target || !token) return state("receiver_unconfigured");
    const before = await snapshot(key);
    if (!valid()) return;
    if (!before) return state("no_matching_queue");
    if (!before.tail) return state("respecting_queue");
    if (lastWrite === before.occurrence) return state("awaiting_advance");

    if (clock() >= expires) {
      const loaded = await catalog(get,readProfiles(profiles));
      if (!loaded.size) return state("empty_catalog");
      songs = loaded;
      status.size = songs.size;
      status.matched = [...songs.values()].filter(song => song.neighborhoods.length).length;
      expires = clock() + 30*60*1000;
    }
    if (!valid()) return;
    const seed = songs.get(key);
    if (!seed) return state("unknown_seed");
    const result = await choose({
      current:seed, songs:songs.values(), history:history.map(k => songs.get(k)).filter(Boolean),
      mode, hour:new Date(clock()).getHours(), records:getRecords(), skips,
    },pick);
    if (!valid()) return;
    if (!result) return state("no_compatible_track");
    const server = (await get("/identity")).machineIdentifier;
    if (!/^[a-z0-9_-]+$/i.test(server || "")) return state("server_unknown");

    const check = await snapshot(key);
    if (!valid() || !check?.tail || check.occurrence !== before.occurrence ||
        check.version !== before.version || check.count !== before.count) return state("queue_changed");

    // A timed-out PUT may already have reached Plex. Never replay it for this occurrence.
    lastWrite = before.occurrence;
    status.method = result.method;
    status.refresh = "";
    const uri = "server://" + server + "/com.plexapp.plugins.library/library/metadata/" + result.song.key;
    const updated = await request(base,"/playQueues/"+before.queue,{uri,next:0},"PUT",true);
    if (!valid()) return;
    if (String(updated?.playQueueID) !== before.queue) return state("write_unconfirmed");
    const after = await get("/playQueues/"+before.queue,{window:4,center:before.id});
    const index = after.Metadata?.findIndex(t => String(t.playQueueItemID) === before.id) ?? -1;
    if (index < 0 || String(after.Metadata[index+1]?.ratingKey) !== result.song.key) return state("write_unconfirmed");
    if (!valid() || (await active(key))?.queueId !== before.queue || !valid()) return;
    state("queued");
    try {
      await local("/player/playback/refreshPlayQueue",{playQueueID:before.queue,type:"music"});
      status.refresh = "sent";
    } catch { status.refresh = "unconfirmed"; }
  }

  function observe({ key, mode, playing, allowed }) {
    status.mode = mode;
    const signature = playing ? key + "/" + mode : "";
    if (signature !== observed) {
      observed = signature;
      nextCheck = 0;
      epoch++;
    }
    if (!playing || !allowed()) return state("suspended");
    if (key !== current) {
      if (current) history = [...history.slice(-23),current];
      current = key;
    }
    if (busy || clock() < nextCheck) return;
    const serial = epoch;
    const valid = () => serial === epoch && allowed();
    busy = true;
    nextCheck = clock()+15000;
    return fill(key,mode,valid).catch(err => {
      if (valid()) state(/^plex_http_\d+$/.test(err.message) ? err.message : "lookup_failed");
    }).finally(() => { busy = false; });
  }

  return {
    observe,
    feedback(skipped) { skips = skipped ? Math.min(skips+1,5) : 0; },
    suspend() { epoch++; observed = ""; state("suspended"); },
    status:() => ({...status, skips}),
  };
}

module.exports = { createPlexDJ, catalog, cursor };
