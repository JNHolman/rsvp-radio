"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createMusicIngest } = require("./music-ingest");
const { source, profile, chooseRadio, radioLane, recordingMatches } = require("./track-dj");
const { parseTimelineQueueContext, parseCurrentQueueContext } = require("./plex-queue");

function readProfiles(filename) {
  if (!filename || !fs.existsSync(filename)) return new Map();
  const rows = JSON.parse(fs.readFileSync(filename,"utf8"));
  return new Map(rows.map(row => [String(row.key),row]));
}

async function catalog(get, verified, { ingest, jobs = new Map() } = {}) {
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
        let song;
        const key = String(track.ratingKey);
        if (ingest && !recordingMatches(track,verified.get(key))) {
          const {record,job} = ingest.lookup(track,pool);
          if (job) jobs.set(key,job);
          if (record) song = profile(track,pool,new Map([[key,record]]));
        }
        song ||= profile(track,pool,verified);
        if (song) songs.set(song.key,song);
      }
      offset += items.length;
      if (offset >= Number(page.totalSize ?? list.leafCount ?? offset)) break;
    }
  }
  // Include reconciled library tracks even when an era playlist omits them.
  for (const [key] of verified) {
    if (songs.has(key) || !/^\d+$/.test(key)) continue;
    try {
      const track = (await get("/library/metadata/" + key)).Metadata?.[0];
      const song = track && profile(track,null,verified);
      if (song?.key === key) songs.set(key,song);
    } catch (error) {
      if (error.message !== "plex_http_404") throw error;
    }
  }
  return songs;
}

// Plex marks explicitly queued items with playQueueLastAddedItemID.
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
  const added = String(queue.playQueueLastAddedItemID || "");
  const addedIndex = entries.findIndex(item => String(item.playQueueItemID) === added);
  const manualPending = !!added && (addedIndex < 0 || addedIndex > index);
  const next = entries[index+1];
  const positionKnown = Number.isSafeInteger(position) && position >= 0 && position < total;
  const canInsert = tail || (positionKnown && !!queue.playQueueSourceURI && !!next && !manualPending);
  return { id, tail, canInsert, manualPending, added, version:String(queue.playQueueVersion ?? ""),
    count:total, nextId:String(next?.playQueueItemID || ""), nextKey:String(next?.ratingKey || "") };

}

function createPlexDJ({ base, player, target, token, profiles, getRecords, pick, skipThreshold = 2, skipWindowMs = 600000, fetchImpl = fetch, clock = Date.now, musicRoot = "/mnt/music/RSVP Radio", ingestFactory = createMusicIngest }) {
  const headers = { "X-Plex-Token":token, "X-Plex-Client-Identifier":"rsvp-radio" };
  const status = { state:"waiting", size:0, matched:0, method:"", refresh:"", skipThreshold, skipWindowMs };
  const ingest = profiles && fs.existsSync(profiles) ? ingestFactory({
    root:musicRoot, filename:path.join(path.dirname(profiles),"neighborhoods-auto.json"),pick,clock,
  }) : null;
  let loading = null, liveJobs = new Map();
  let songs = new Map(), history = [], current = "", queue = "", lane = "", clean = 0;
  let skipEvents = [], planned = null, write = null;
  let expires = 0, nextCheck = 0, busy = false, observed = "", epoch = 0;
  const state = name => { status.state = name; };
  const resetDirection = () => { lane = ""; clean = 0; skipEvents = []; planned = null; };
  const resetSession = () => { resetDirection(); history = []; current = ""; queue = ""; write = null; };
  const recentSkips = () => skipEvents.filter(event => clock()-event.at <= skipWindowMs);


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

  function updateCatalogCounts() {
    status.size = songs.size;
    status.matched = [...songs.values()].filter(song => song.neighborhoods.length).length;
    status.bpm = [...songs.values()].filter(song => song.bpm).length;
  }

  function refreshCatalog() {
    if (loading) return loading;
    if (clock() < expires) return Promise.resolve();
    loading = (async () => {
      try {
        const jobs = new Map();
        const loaded = await catalog(get,readProfiles(profiles),{ingest,jobs});
        if (!loaded.size) throw Error("empty_catalog");
        songs = loaded;
        liveJobs = jobs;
        updateCatalogCounts();
        status.catalog = "ready";
        expires = clock() + 30*60*1000;
        if (ingest) ingest.enqueue([...jobs.values()],(job,row) => {
          if (liveJobs.get(job.key)?.fingerprint !== job.fingerprint || !songs.has(job.key)) return;
          const song = profile(job.track,job.pool,new Map([[job.key,row]]));
          if (song) songs.set(job.key,song);
          liveJobs.delete(job.key);
          updateCatalogCounts();
        });
      } catch (error) {
        status.catalog = songs.size ? "stale" : "unavailable";
        expires = clock() + 60000;
        if (!songs.size && error.message !== "empty_catalog") throw error;
      }
    })().finally(()=>{ loading = null; });
    return loading;
  }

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

  async function confirmWrite(before,key,valid) {
    if (!write || write.occurrence !== before.occurrence) return false;
    if (before.nextKey !== write.key || before.nextId === write.previousNextId) {
      if (status.refresh !== "sent") state("write_unconfirmed");
      else state("respecting_queue");
      return true;
    }
    if (!valid() || (await active(key))?.queueId !== before.queue || !valid()) return true;
    planned = {key:write.key,lane:write.lane};
    state("queued");
    if (!write.existing && status.refresh !== "sent") {
      try {
        await local("/player/playback/refreshPlayQueue",{playQueueID:before.queue,type:"music"});
        status.refresh = "sent";
      } catch { status.refresh = "unconfirmed"; }
    }
    return true;
  }

  async function fill(key, mode, manual, valid) {
    if (!target || !token) return state("receiver_unconfigured");
    const before = await snapshot(key);
    if (!valid()) return;
    if (!before) return state("no_matching_queue");
    if (queue && queue !== before.queue) resetSession();
    queue = before.queue;
    if (key !== current) {
      if (current) history = [...history.slice(-23),current];
      const chosen = planned || write;
      if (chosen?.key === key) {
        if (chosen.lane !== lane) { lane = chosen.lane; clean = 0; }
      } else if (current) {
        // A same-queue jump seeds the observed song. Preserve recent skip evidence
        // even when the receiver advances before an in-flight selection is confirmed.
        lane = ""; clean = 0;
      }
      current = key;
      planned = null;
      write = null;
    }
    if (await confirmWrite(before,key,valid)) return;
    if (!before.canInsert) return state("respecting_queue");

    await refreshCatalog();
    if (!valid()) return;
    if (!songs.size) return state("empty_catalog");
    const seed = songs.get(key);
    if (!seed) return state("unknown_seed");
    lane = radioLane(seed,lane);
    const skips = recentSkips();
    const result = await chooseRadio({
      current:seed, songs:songs.values(), history:history.map(k => songs.get(k)).filter(Boolean),
      mode, manual, date:new Date(clock()), records:getRecords(), skips:skips.length, skipThreshold,
      skippedLanes:skips.map(event => event.lane), clean, lane,
    },pick);
    if (!valid()) return;
    if (!result) return state("no_compatible_track");
    const server = (await get("/identity")).machineIdentifier;
    if (!/^[a-z0-9_-]+$/i.test(server || "")) return state("server_unknown");

    const check = await snapshot(key);
    if (!valid() || !check?.canInsert || check.occurrence !== before.occurrence ||
        check.version !== before.version || check.count !== before.count ||
        check.added !== before.added || check.nextId !== before.nextId) return state("queue_changed");

    if (result.song.key === before.nextKey) {
      write = {occurrence:before.occurrence,key:result.song.key,lane:result.lane,previousNextId:"",existing:true};
      status.method = result.method;
      status.refresh = "not_needed";
      await confirmWrite(check,key,valid);
      return;
    }

    // Never duplicate an uncertain write. Subsequent polls can verify it and retry only the refresh.
    write = {occurrence:before.occurrence,key:result.song.key,lane:result.lane,previousNextId:before.nextId};
    status.method = result.method;
    status.refresh = "";
    const uri = "server://" + server + "/com.plexapp.plugins.library/library/metadata/" + result.song.key;
    try {
      await request(base,"/playQueues/"+before.queue,{uri,next:before.tail ? 0 : 1},"PUT",true);
    } catch (error) {
      // A documented rejection did not add an item, unlike an ambiguous disconnect.
      if (/^plex_http_(400|401|403|404)$/.test(error.message)) write = null;
      throw error;
    }
    if (!valid()) return;
    const after = await snapshot(key);
    if (!valid() || !after || after.occurrence !== before.occurrence) return state("write_unconfirmed");
    await confirmWrite(after,key,valid);
  }

  function observe({ key, mode, manual = false, playing, allowed }) {
    status.mode = mode;
    if (ingest && token && clock() >= expires) refreshCatalog().catch(()=>{});
    const signature = playing ? key + "/" + mode + "/" + manual : "";
    if (signature !== observed) {
      observed = signature;
      nextCheck = 0;
      epoch++;
    }
    if (!playing || !allowed()) return state("suspended");
    if (busy || clock() < nextCheck) return;
    const serial = epoch;
    const valid = () => serial === epoch && allowed();
    busy = true;
    nextCheck = clock()+15000;
    return fill(key,mode,manual,valid).catch(err => {
      if (valid()) state(/^plex_http_\d+$/.test(err.message) ? err.message : "lookup_failed");
    }).finally(() => { busy = false; });
  }

  return {
    observe,
    feedback(skipped,key = current) {
      if (skipped) {
        clean = 0;
        const song = songs.get(key);
        skipEvents = [...recentSkips(),{at:clock(),lane:song ? radioLane(song,lane) : lane}].slice(-5);
      } else { clean++; skipEvents = []; }
    },
    suspend() { epoch++; observed = ""; state("suspended"); },
    endSession() { epoch++; observed = ""; nextCheck = 0; resetSession(); state("waiting"); },
    status:() => ({...status, automatic:ingest?.status(), lane, clean, skips:recentSkips().length, nextLane:planned?.lane || ""}),
  };
}

module.exports = { createPlexDJ, catalog, cursor };
