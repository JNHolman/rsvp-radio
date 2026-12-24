"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createMusicIngest } = require("./music-ingest");
const { source, profile, chooseRadio, radioLane, recordingMatches, normalizeRadioRecent } = require("./track-dj");
const { parseMusicTimeline, parseCurrentQueueContext } = require("./plex-queue");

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
  const canInsert = tail || (positionKnown && !!next && !manualPending);
  return { id, tail, canInsert, manualPending, added, version:String(queue.playQueueVersion ?? ""),
    count:total, nextId:String(next?.playQueueItemID || ""), nextKey:String(next?.ratingKey || "") };

}

function createPlexDJ({ base, player, target, token, profiles, getRecords, pick, recent = [], onRecentChanged = () => {}, skipThreshold = 2, skipWindowMs = 600000, fetchImpl = fetch, clock = Date.now, musicRoot = "/mnt/music/RSVP Radio", ingestFactory = createMusicIngest }) {
  const headers = { "X-Plex-Token":token, "X-Plex-Client-Identifier":"rsvp-radio-dj" };
  const status = { state:"waiting", size:0, matched:0, method:"", refresh:"", skipThreshold, skipWindowMs };
  const ingest = profiles && fs.existsSync(profiles) ? ingestFactory({
    root:musicRoot, filename:path.join(path.dirname(profiles),"neighborhoods-auto.json"),pick,clock,
  }) : null;
  let loading = null, liveJobs = new Map();
  let recentKeys = normalizeRadioRecent(recent), lastHeard = "", reconcileRecent = !recentKeys.length;
  let orphan = null, commandId = 0;
  let songs = new Map(), history = [], current = "", queue = "", lane = "", clean = 0;
  let skipEvents = [], planned = null, write = null;
  let expires = 0, nextCheck = 0, busy = false, observed = "", epoch = 0;
  const state = name => { status.state = name; };
  const resetDirection = () => { lane = ""; clean = 0; skipEvents = []; planned = null; };
  const resetSession = () => { resetDirection(); history = []; current = ""; queue = ""; write = null; orphan = null; };
  const recentSkips = () => skipEvents.filter(event => clock()-event.at <= skipWindowMs);
  function saveRecent(keys) {
    const next = normalizeRadioRecent(keys);
    if (next.join(",") === recentKeys.join(",")) return;
    recentKeys = next;
    onRecentChanged([...recentKeys]);
  }
  function remember(key) {
    if (!/^\d+$/.test(key) || lastHeard === key) return;
    lastHeard = key;
    saveRecent([...recentKeys,key]);
  }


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
    ...params, commandID:(commandId = Math.max(commandId+1,clock())), "X-Plex-Target-Client-Identifier":target, "X-Plex-Client-Identifier":"rsvp-radio-dj",
  });

  function updateCatalogCounts() {
    status.size = songs.size;
    status.matched = [...songs.values()].filter(song => song.neighborhoods.length).length;
    status.bpm = [...songs.values()].filter(song => song.bpm).length;
  }

  function applyProfile(job,row) {
    if (liveJobs.get(job.key)?.fingerprint !== job.fingerprint || !songs.has(job.key)) return;
    const song = profile(job.track,job.pool,new Map([[job.key,row]]));
    if (song) songs.set(job.key,song);
    liveJobs.delete(job.key);
    updateCatalogCounts();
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
        if (reconcileRecent) {
          // Seed the first upgraded process from previously recorded plays/skips.
          const past = Object.entries(getRecords() || {}).filter(([key])=>songs.has(key)).map(([key,record])=>({
            key, at:Math.max(0,...(Array.isArray(record.history) ? record.history : []).map(event=>Number(event.ts)||0)),
          })).filter(row=>row.at>0).sort((a,b)=>a.at-b.at).map(row=>row.key);
          saveRecent([...past,...recentKeys]);
          reconcileRecent = false;
        }
        if (ingest) ingest.enqueue([...jobs.values()],applyProfile);
      } catch (error) {
        status.catalog = songs.size ? "stale" : "unavailable";
        expires = clock() + 60000;
        if (!songs.size && error.message !== "empty_catalog") throw error;
      }
    })().finally(()=>{ loading = null; });
    return loading;
  }

  async function receiver(key) {
    const timeline = parseMusicTimeline(await local("/player/timeline/poll",{wait:0}));
    if (timeline?.state !== "playing" || timeline.ratingKey !== key) return null;
    const ctx = timeline.queueId ? {queueId:timeline.queueId,itemId:timeline.itemId,ratingKey:key} :
      parseCurrentQueueContext(await request(base,"/status/sessions",{}),target);
    if (ctx && ctx.ratingKey !== key) return null;
    return {timeline,ctx};
  }

  async function snapshot(key) {
    const live = await receiver(key);
    if (!live) return null;
    const {timeline,ctx} = live;
    if (!ctx) {
      // A local single-item container may have no server-side play queue yet.
      const single = !timeline.containerKey || timeline.containerKey.split("?")[0] === "/library/metadata/"+key;
      return single ? {orphan:true,timeline,queue:""} : null;
    }
    let q;
    try { q = await get("/playQueues/"+ctx.queueId,{window:4,...(ctx.itemId ? {center:ctx.itemId} : {})}); }
    catch (error) {
      if (error.message === "plex_http_404") return {orphan:true,timeline,queue:ctx.queueId};
      throw error;
    }
    const item = cursor(q,ctx);
    if (!item) return null;
    return { ...item, timeline, queue:ctx.queueId, occurrence:ctx.queueId + "/" + item.id };
  }

  async function seedFor(key) {
    if (songs.has(key)) return songs.get(key);
    if (!ingest || !/^\d+$/.test(key)) return null;
    const track = (await get("/library/metadata/"+key)).Metadata?.[0];
    if (!track || String(track.ratingKey) !== key) return null;
    const pool = localPool(track,musicRoot);
    if (!pool) return null;
    const {record,job} = ingest.lookup(track,pool);
    if (!record && !job) return null;
    const seed = profile(track,pool,new Map(record ? [[key,record]] : []));
    if (!seed) return null;
    songs.set(key,seed);
    updateCatalogCounts();
    if (job) {
      liveJobs.set(key,job);
      ingest.enqueue([job],applyProfile);
    }
    return seed;
  }

  const uriFor = (server,key) => "server://" + server + "/com.plexapp.plugins.library/library/metadata/" + key;

  async function adoptSingleSong(before,key,result,server,valid) {
    // Only recover a genuinely unavailable queue, and only after a second live
    // observation. Never seek or restart a valid queue or act on stop/pause.
    const identity = key + "/" + before.queue;
    if (orphan?.identity !== identity) {
      orphan = {identity,attempted:false};
      nextCheck = Math.min(nextCheck,clock()+2500);
      return state("waiting_for_single_song_queue");
    }
    if (orphan.attempted) return state("queue_adoption_unconfirmed");
    const stillOrphan = async () => {
      const live = await snapshot(key);
      if (!valid() || !live?.orphan || live.queue !== before.queue) return null;
      const {timeline} = live;
      if (!Number.isSafeInteger(timeline.time) || !Number.isSafeInteger(timeline.duration) ||
          timeline.duration-timeline.time<3000 || (timeline.machineIdentifier && timeline.machineIdentifier!==server)) return null;
      return live;
    };
    if (!await stillOrphan()) return state("queue_changed");
    // Create under the DJ controller, leaving the receiver's queue untouched
    // until the new seed-plus-successor container is confirmed.
    orphan.attempted = true;
    const created = await request(base,"/playQueues",{
      uri:uriFor(server,key),type:"audio",key:"/library/metadata/"+key,shuffle:0,repeat:0,continuous:0,
    },"POST",true);
    const id = String(created.playQueueID || "");
    if (!/^\d+$/.test(id)) return state("queue_creation_unconfirmed");
    const ctx = {queueId:id,ratingKey:key,itemId:String(created.playQueueSelectedItemID || "")};
    const start = cursor(created,ctx);
    if (!start?.tail || start.count!==1) return state("queue_creation_unconfirmed");
    await request(base,"/playQueues/"+id,{uri:uriFor(server,result.song.key),next:1},"PUT",true);
    const prepared = cursor(await get("/playQueues/"+id,{window:4}),ctx);
    if (prepared?.nextKey !== result.song.key) return state("queue_creation_unconfirmed");
    const latest = await stillOrphan();
    if (!latest) return state("queue_changed");
    const origin = new URL(base);
    if (!["http:","https:"].includes(origin.protocol)) return state("server_unknown");
    write = {occurrence:id+"/"+start.id,key:result.song.key,lane:result.lane,previousNextId:"",existing:true};
    status.method = result.method;
    status.refresh = "not_needed";
    await local("/player/playback/playMedia",{
      key:"/library/metadata/"+key,containerKey:"/playQueues/"+id+"?window=200&own=1",
      offset:latest.timeline.time,machineIdentifier:server,address:origin.hostname,
      port:origin.port || (origin.protocol==="https:" ? "443" : "80"),protocol:origin.protocol.slice(0,-1),token,type:"music",
    });
    queue = id;
    const after = await snapshot(key);
    if (valid() && write && after?.occurrence === write.occurrence) await confirmWrite(after,key,valid);
    else state("queue_adoption_unconfirmed");
  }

  async function confirmWrite(before,key,valid) {
    if (!write || write.occurrence !== before.occurrence) return false;
    if (before.nextKey !== write.key || before.nextId === write.previousNextId) {
      if (status.refresh !== "sent") state("write_unconfirmed");
      else state("respecting_queue");
      return true;
    }
    if (!valid()) return true;
    const live = await receiver(key);
    if (live?.ctx?.queueId !== before.queue || !valid()) return true;
    planned = {key:write.key,lane:write.lane};
    state("queued");
    if (!write.existing && status.refresh !== "sent") {
      try {
        await local("/player/playback/refreshPlayQueue",{playQueueID:before.queue,type:"music"});
        status.refresh = "sent";
      } catch { status.refresh = "unconfirmed"; }
    }
    if (valid() && (live.timeline.repeat || live.timeline.shuffle)) {
      try { await local("/player/playback/setParameters",{type:"music",repeat:0,shuffle:0}); }
      catch { state("queue_parameters_unconfirmed"); }
    }
    return true;
  }

  async function fill(key, mode, manual, valid) {
    if (!target || !token) return state("receiver_unconfigured");
    const before = await snapshot(key);
    if (!valid()) return;
    if (!before) return state("no_matching_queue");
    if (!before.orphan) {
      if (queue && queue !== before.queue) resetSession();
      queue = before.queue;
      orphan = null;
    }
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
      orphan = null;
    }
    if (!before.orphan && await confirmWrite(before,key,valid)) return;
    if (!before.orphan && !before.canInsert) return state("respecting_queue");

    await refreshCatalog();
    if (!valid()) return;
    if (!songs.size) return state("empty_catalog");
    const seed = await seedFor(key);
    if (!valid()) return;
    if (!seed) return state("unknown_seed");
    lane = radioLane(seed,lane);
    const skips = recentSkips();
    const result = await chooseRadio({
      current:seed, songs:songs.values(), history:history.map(k => songs.get(k)).filter(Boolean),
      recentKeys, recentTracks:recentKeys.map(k=>songs.get(k)).filter(Boolean),
      mode, manual, date:new Date(clock()), records:getRecords(), skips:skips.length, skipThreshold,
      skippedLanes:skips.map(event => event.lane), clean, lane,
    },pick);
    if (!valid()) return;
    if (!result) return state("no_compatible_track");
    const server = (await get("/identity")).machineIdentifier;
    if (!/^[a-z0-9_-]+$/i.test(server || "") || (before.timeline.machineIdentifier && before.timeline.machineIdentifier!==server)) return state("server_unknown");
    if (before.orphan) return adoptSingleSong(before,key,result,server,valid);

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
    const uri = uriFor(server,result.song.key);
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
    if (playing) remember(String(key));
    else lastHeard = "";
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
    endSession() { epoch++; observed = ""; lastHeard = ""; nextCheck = 0; resetSession(); state("waiting"); },
    status:() => ({...status, automatic:ingest?.status(), recentCount:recentKeys.length, lane, clean, skips:recentSkips().length, nextLane:planned?.lane || ""}),
  };
}

// Source folders are authoritative for recordings selected directly from the
// library before they've appeared in any era playlist.
function localPool(track,root) {
  const file = track.Media?.[0]?.Part?.[0]?.file;
  if (!file || !path.isAbsolute(file)) return null;
  const relative = path.relative(root,file);
  if (relative.startsWith(".."+path.sep) || path.isAbsolute(relative)) return null;
  const [period,category] = relative.toLowerCase().split(path.sep).map(v=>v.trim());
  const decade = /^(\d{2}|20\d{2})s$/.exec(period);
  const range = /^(20\d{2})-20\d{2}$/.exec(period);
  const value = Number(decade?.[1] || range?.[1]) || 0;
  const era = value && (value<100 ? 1900+value : Math.floor(value/10)*10);
  if (/reggae|afrobeat/.test(category || "")) return {family:"reggae",era:0};
  if (!era) return null;
  if (/hip.hop|rap/.test(category || "")) return {family:"rap",era};
  if (/r&b|soul|funk/.test(category || "")) return {family:era===1970 ? "soul" : "rnb",era};
  return null;
}

module.exports = { createPlexDJ, catalog, cursor };
