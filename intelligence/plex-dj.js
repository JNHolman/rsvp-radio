"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createMusicIngest } = require("./music-ingest");
const { source, profile, albumInfoFor, chooseRadio, radioLane, recordingMatches, normalizeRadioRecent } = require("./track-dj");
const { parseMusicTimeline, parseCurrentQueueContext, normalizeManagedQueue } = require("./plex-queue");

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
  const added = /^\d+$/.test(String(queue.playQueueLastAddedItemID || "")) &&
    Number(queue.playQueueLastAddedItemID)>0 ? String(queue.playQueueLastAddedItemID) : "";
  const addedIndex = entries.findIndex(item => String(item.playQueueItemID) === added);
  const positionKnown = Number.isSafeInteger(position) && position >= 0 && position < total;
  const future = entries.slice(index+1).map(item=>({id:String(item.playQueueItemID || ""),key:String(item.ratingKey || "")}));
  if (future.some(item=>!/^\d+$/.test(item.id)||!/^\d+$/.test(item.key))) return null;
  const completeFuture=positionKnown && position+future.length===total-1;
  const manualFuture=added && addedIndex<0 && !completeFuture ? null :
    addedIndex>index ? future.slice(0,addedIndex-index) : [];
  const manualPending=manualFuture===null || manualFuture.length>0;
  const canInsert=tail || (positionKnown && future.length>0 && !manualPending);
  return {id,tail,canInsert,manualPending,manualFuture,added,version:String(queue.playQueueVersion ?? ""),
    count:total,future,completeFuture,nextId:future[0]?.id || "",nextKey:future[0]?.key || ""};

}

// Album sleeves are presentation metadata, not DJ candidates. Search the
// owned Plex library only on a missed catalog lookup, without blocking playback.
function createAlbumLookup(get, catalogSongs, clock = Date.now) {
  const cache = new Map(), pending = new Set();
  let revision = 0;
  function find(artist, title) {
    const direct = albumInfoFor(catalogSongs(), artist, title, true);
    if (direct) return direct;
    const key = JSON.stringify([artist, title]);
    const old = cache.get(key);
    if (old && old.until > clock()) return old.value;
    if (!artist || !title || pending.has(key) || pending.size >= 2) return null;
    pending.add(key);
    const clean = String(title).replace(/(?:\s*[([](?:clean|dirty|explicit|radio edit|album version|request)[)\]])+$/i, "").trim();
    const phrase = clean.split(/['’?!]/).map(part => part.trim().replace(/^\w\s+|\s+\w$/g, "").trim()).sort((a,b)=>b.length-a.length)[0];
    const lead = String(artist).split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i)[0];
    const queries = [...new Set([phrase || clean, lead].filter(Boolean))];
    void (async () => {
      let result = null;
      const candidates = new Map();
      for (const query of queries) {
        const response = await get("/hubs/search", { query, limit: 25 });
        for (const track of (response.Hub || []).flatMap(h => h.Metadata || [])) {
          if (track.type !== "track") continue;
          candidates.set(String(track.ratingKey), {
            artist: track.originalTitle || track.grandparentTitle,
            title: track.title, displayTitle:track.title, album: track.parentTitle,
            albumThumb: track.parentThumb || track.thumb,
          });
        }
        result = albumInfoFor([...catalogSongs(), ...candidates.values()], artist, title, true);
        if (result) break;
      }
      return result;
    })().then(value => {
      cache.set(key,{value,until:clock()+(value ? 1800000 : 600000)});
    }).catch(() => {
      cache.set(key,{value:null,until:clock()+60000});
    }).finally(() => {
      pending.delete(key);
      if (cache.size > 512) cache.delete(cache.keys().next().value);
      revision++;
    });
    return null;
  }
  return { find, revision:()=>revision };
}

function createPlexDJ({ base, player, target, onReceiverFailure = () => {}, token, profiles, getRecords, pick, recent = [], onRecentChanged = () => {}, managedQueue = null, onQueueChanged = () => {}, skipThreshold = 2, skipWindowMs = 600000, fetchImpl = fetch, clock = Date.now, musicRoot = "/mnt/music/RSVP Radio", ingestFactory = createMusicIngest }) {
  const headers = { "X-Plex-Token":token, "X-Plex-Client-Identifier":"rsvp-radio-dj" };
  const status = { state:"waiting", size:0, matched:0, method:"", refresh:"", skipThreshold, skipWindowMs };
  const ingest = profiles && fs.existsSync(profiles) ? ingestFactory({
    root:musicRoot, filename:path.join(path.dirname(profiles),"neighborhoods-auto.json"),pick,clock,
  }) : null;
  let loading = null, liveJobs = new Map();
  let recentKeys = normalizeRadioRecent(recent), lastHeard = "", reconcileRecent = !recentKeys.length;
  const PLAN_SIZE = 3;
  let owner = normalizeManagedQueue(managedQueue), adoption = null, commandId = 0;
  if (owner) owner.refreshPending=true;
  let pending = null, replan = false, serverId = "";
  let songs = new Map(), history = [], current = "", queue = "", lane = "", clean = 0;
  let skipEvents = [];
  let expires = 0, nextCheck = 0, busy = false, observed = "", epoch = 0;
  const state = name => { status.state = name; };
  const resetDirection = () => { lane = ""; clean = 0; skipEvents = []; replan = false; };
  const resetSession = () => { resetDirection(); history = []; current = ""; queue = ""; pending = null; adoption = null; };
  const recentSkips = () => skipEvents.filter(event => clock()-event.at <= skipWindowMs);
  function saveOwner(value) {
    const next=normalizeManagedQueue(value);
    if (JSON.stringify(owner)===JSON.stringify(next)) return;
    owner=next;
    onQueueChanged(owner);
  }
  const autoFor = id => owner?.auto.find(item=>item.id===id);
  const ownedAuto = item => autoFor(item.id)?.key===item.key;
  const ids = items => items.map(item=>item.id).join(",");
  const keys = items => items.map(item=>item.key).join(",");
  function sameQueue(a,b) {
    if (!a || !b || a.queue!==b.queue || !!a.orphan!==!!b.orphan) return false;
    if (a.orphan) return true;
    return a.occurrence===b.occurrence && a.version===b.version && a.count===b.count &&
      a.added===b.added && ids(a.future)===ids(b.future);
  }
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
  const albumLookup = createAlbumLookup(get, () => songs.values(), clock);
  const local = (path,params) => request(player,path,{
    ...params, commandID:(commandId = Math.max(commandId+1,clock())), "X-Plex-Target-Client-Identifier":target, "X-Plex-Client-Identifier":"rsvp-radio-dj",
  }).catch(async error => {
    await onReceiverFailure();
    throw error;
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
    let item = cursor(q,ctx);
    if (!item) return null;
    if (item.manualFuture===null || (owner?.id===ctx.queueId && !item.completeFuture)) {
      item=cursor(await get("/playQueues/"+ctx.queueId,{window:200,...(ctx.itemId ? {center:ctx.itemId} : {})}),ctx);
      if (!item) return null;
    }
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

  function publishPlan(view) {
    const upcoming=view?.future || [];
    status.upcoming=upcoming.map(item=>({key:item.key,source:ownedAuto(item)?"dj":"manual",lane:ownedAuto(item)?autoFor(item.id).lane:""}));
    status.nextLane=status.upcoming.find(item=>item.source==="dj")?.lane || "";
    status.planned=status.upcoming.filter(item=>item.source==="dj").length;
  }

  async function choosePlan(seed, prefix, needed, mode, manual) {
    let anchor=seed, projectedLane=radioLane(seed,lane), projectedClean=clean;
    let projectedHistory=history.map(k=>songs.get(k)).filter(Boolean);
    const blocked=[...recentKeys,...prefix.map(item=>item.key)];
    const records=getRecords();
    const skips=recentSkips();
    for (const item of prefix) {
      const track=songs.get(item.key);
      if (!track) continue;
      projectedHistory.push(anchor);
      const nextLane=ownedAuto(item) ? autoFor(item.id).lane : radioLane(track,projectedLane);
      projectedClean=nextLane===projectedLane ? projectedClean+1 : 0;
      anchor=track;projectedLane=nextLane;
    }
    const plan=[];
    for (let n=0;n<needed;n++) {
      const result=await chooseRadio({
        current:anchor,songs:songs.values(),history:projectedHistory,
        recentKeys:blocked,recentTracks:blocked.map(k=>songs.get(k)).filter(Boolean),
        mode,manual,date:new Date(clock()),records,skips:n===0 && !prefix.length ? skips.length : 0,skipThreshold,
        skippedLanes:skips.map(event=>event.lane),clean:projectedClean,lane:projectedLane,
      },pick);
      if (!result) break;
      plan.push({key:result.song.key,lane:result.lane,method:result.method});
      blocked.push(result.song.key);
      projectedHistory=[...projectedHistory.slice(-23),anchor];
      projectedClean=result.lane===projectedLane ? projectedClean+1 : 0;
      anchor=result.song;projectedLane=result.lane;
    }
    return plan;
  }

  async function notifyReceiver(key,view,valid) {
    if (!valid() || owner?.id!==view.queue) return;
    const live=await receiver(key);
    if (!valid() || live?.ctx?.queueId!==view.queue) return;
    if (owner.refreshPending) {
      try {
        await local("/player/playback/refreshPlayQueue",{playQueueID:view.queue,type:"music"});
        if (!valid()) return;
        status.refresh="sent";
        saveOwner({...owner,refreshPending:false});
      } catch { status.refresh="unconfirmed"; }
    }
    if (valid() && (live.timeline.repeat || live.timeline.shuffle)) {
      try { await local("/player/playback/setParameters",{type:"music",repeat:0,shuffle:0}); }
      catch { state("queue_parameters_unconfirmed"); }
    }
  }

  async function adoptQueue(before,key,seed,mode,manual,server,valid) {
    const identity=key+"/"+before.queue+"/"+(before.occurrence || "");
    if (adoption?.identity!==identity) adoption={identity,attempted:false,seen:0};
    if (before.orphan && adoption.seen++===0) {
      nextCheck=Math.min(nextCheck,clock()+2500);
      return state("waiting_for_single_song_queue");
    }
    if (adoption.attempted) return state("queue_adoption_unconfirmed");
    const manualItems=before.orphan ? [] : before.manualFuture;
    if (!manualItems) return state("manual_queue_not_fully_reported");
    async function unchanged() {
      const live=await snapshot(key);
      if (!valid() || !sameQueue(before,live)) return null;
      const tl=live.timeline;
      if (!Number.isSafeInteger(tl.time) || !Number.isSafeInteger(tl.duration) ||
          tl.duration-tl.time<5000 || (tl.machineIdentifier && tl.machineIdentifier!==server)) return null;
      return live;
    }
    const plan=await choosePlan(seed,manualItems,PLAN_SIZE,mode,manual);
    if (!plan.length) return state("no_compatible_track");
    if (!await unchanged()) return state("queue_changed");
    adoption.attempted=true;
    const created=await request(base,"/playQueues",{
      uri:uriFor(server,key),type:"audio",key:"/library/metadata/"+key,shuffle:0,repeat:0,continuous:0,
    },"POST",true);
    const id=String(created.playQueueID || "");
    if (!/^\d+$/.test(id) || id===before.queue) return state("queue_creation_unconfirmed");
    const ctx={queueId:id,ratingKey:key,itemId:String(created.playQueueSelectedItemID || "")};
    const start=cursor(created,ctx);
    if (!start?.tail || start.count!==1) return state("queue_creation_unconfirmed");
    const expected=[...manualItems,...plan];
    // Build a separate queue while the original plays; never delete source playlist items.
    for (const item of expected) {
      if (!valid()) return;
      await request(base,"/playQueues/"+id,{uri:uriFor(server,item.key),next:0},"PUT",true);
    }
    const prepared=cursor(await get("/playQueues/"+id,{window:200}),ctx);
    if (!prepared?.completeFuture || keys(prepared.future)!==keys(expected)) return state("queue_creation_unconfirmed");
    const latest=await unchanged();
    if (!latest) return state("queue_changed");
    const origin=new URL(base);
    if (!["http:","https:"].includes(origin.protocol)) return state("server_unknown");
    const auto=prepared.future.slice(manualItems.length).map((item,n)=>({...item,lane:plan[n].lane}));
    // Persist ownership before the command, including if its response is lost.
    saveOwner({id,auto,refreshPending:true});
    status.method=plan[0].method;
    status.refresh="pending";
    await local("/player/playback/playMedia",{
      key:"/library/metadata/"+key,containerKey:"/playQueues/"+id+"?window=200&own=1",
      offset:latest.timeline.time,machineIdentifier:server,address:origin.hostname,
      port:origin.port || (origin.protocol==="https:" ? "443" : "80"),protocol:origin.protocol.slice(0,-1),token,type:"music",
    });
    const after=await snapshot(key);
    if (!valid() || after?.queue!==id || after.occurrence!==id+"/"+start.id) return state("queue_adoption_unconfirmed");
    queue=id;
    adoption=null;
    replan=false;
    state("queued");
    publishPlan(after);
    await notifyReceiver(key,after,valid);
  }

  async function reconcilePending(view) {
    if (!pending || pending.queue!==view.queue) { pending=null; return true; }
    const fresh=view.future.filter(item=>!pending.prior.includes(item.id));
    if (fresh.length===1 && fresh[0].key===pending.key) {
      saveOwner({...owner,auto:[...owner.auto,{...fresh[0],lane:pending.lane}],refreshPending:true});
      pending=null;
      return true;
    }
    if (view.occurrence!==pending.occurrence) { pending=null; return true; }
    state("write_unconfirmed");
    return false;
  }

  async function maintainQueue(before,key,seed,mode,manual,server,valid) {
    let view=before;
    if (!view.completeFuture) return state("manual_queue_not_fully_reported");
    if (!await reconcilePending(view)) return;
    if (!valid() || owner?.id!==view.queue) return;
    // Preserve the selected occurrence until its lane has been observed.
    const visible=new Map([[view.id,key],...view.future.map(item=>[item.id,item.key])]);
    saveOwner({...owner,auto:owner.auto.filter(item=>visible.get(item.id)===item.key)});

    const isAuto = ownedAuto;
    const userItems = view.future.filter(item=>!isAuto(item));
    const autoItems = view.future.filter(isAuto);
    const misordered=userItems.some(item=>view.future.findIndex(row=>row.id===item.id)>view.future.findIndex(isAuto));
    const bad=autoItems.some(item=>recentKeys.includes(item.key));
    const remove=(replan || (autoItems.length && misordered) || bad) ? autoItems : autoItems.slice(PLAN_SIZE);
    // Only remove items we personally inserted, never a manual request/current song.
    try {
      for (const item of remove) {
        const check=await snapshot(key);
        if (!valid() || !sameQueue(view,check) || !ownedAuto(item) || !check.future.some(row=>row.id===item.id && row.key===item.key)) return state("queue_changed");
        saveOwner({...owner,refreshPending:true});
        await request(base,"/playQueues/"+view.queue+"/items/"+item.id,{},"DELETE");
        const after=await snapshot(key);
        if (!valid() || after?.occurrence!==view.occurrence || after.future.some(row=>row.id===item.id)) return state("write_unconfirmed");
        view=after;
        saveOwner({...owner,auto:owner.auto.filter(row=>row.id!==item.id)});
      }
      replan=false;
      const needed=Math.max(0,PLAN_SIZE-view.future.filter(isAuto).length);
      const plan=needed ? await choosePlan(seed,view.future,needed,mode,manual) : [];
      if (!valid()) return;
      for (const item of plan) {
        const check=await snapshot(key);
        if (!valid() || !sameQueue(view,check) || owner?.id!==view.queue) return state("queue_changed");
        pending={queue:view.queue,occurrence:view.occurrence,key:item.key,lane:item.lane,prior:view.future.map(row=>row.id)};
        status.method=item.method;
        saveOwner({...owner,refreshPending:true});
        try { await request(base,"/playQueues/"+view.queue,{uri:uriFor(server,item.key),next:0},"PUT",true); }
        catch (error) {
          if (/^plex_http_(400|401|403|404)$/.test(error.message)) pending=null;
          // A lost response is reconciled from the live queue; never blindly retry.
          if (pending) {
            const after=await snapshot(key).catch(()=>null);
            if (valid() && after?.occurrence===view.occurrence && await reconcilePending(after)) view=after;
          }
          throw error;
        }
        const after=await snapshot(key);
        if (!valid() || after?.occurrence!==view.occurrence || !await reconcilePending(after)) return state("write_unconfirmed");
        // A concurrent manual addition or reordering triggers a fresh plan later.
        if (after.future.at(-1)?.key!==item.key || after.future.length!==view.future.length+1 ||
            ids(after.future.slice(0,-1))!==ids(view.future)) return state("queue_changed");
        view=after;
      }
      publishPlan(view);
      state(view.future.length?"queued":"no_compatible_track");
    } finally {
      if (valid() && owner?.id===view.queue && (owner.refreshPending || view.timeline.repeat || view.timeline.shuffle)) await notifyReceiver(key,view,valid);
    }
  }

  async function fill(key,mode,manual,valid) {
    if (!target || !token) return state("receiver_unconfigured");
    const before=await snapshot(key);
    if (!valid()) return;
    if (!before) return state("no_matching_queue");
    if (!before.orphan) {
      if (queue && queue!==before.queue) resetSession();
      queue=before.queue;
    }
    if (key!==current) {
      if (current) history=[...history.slice(-23),current];
      const chosen=owner?.id===before.queue && autoFor(before.id)?.key===key ? autoFor(before.id) : null;
      if (chosen) {
        if (chosen.lane!==lane) { lane=chosen.lane;clean=0; }
      } else if (current) { lane="";clean=0;replan=true; }
      current=key;
      adoption=null;
    }
    await refreshCatalog();
    if (!valid()) return;
    if (!songs.size) return state("empty_catalog");
    const seed=await seedFor(key);
    if (!valid()) return;
    if (!seed) return state("unknown_seed");
    lane=radioLane(seed,lane);
    const server=serverId || (await get("/identity")).machineIdentifier;
    if (!/^[a-z0-9_-]+$/i.test(server || "") || (before.timeline.machineIdentifier && before.timeline.machineIdentifier!==server)) return state("server_unknown");
    serverId=server;
    if (before.orphan) return adoptQueue(before,key,seed,mode,manual,server,valid);
    if (owner?.id!==before.queue) {
      if (before.manualFuture===null) return state("manual_queue_not_fully_reported");
      if (!before.completeFuture || before.future.length!==before.manualFuture.length) {
        return adoptQueue(before,key,seed,mode,manual,server,valid);
      }
      // A single-song or explicit-request-only queue can be extended in place.
      saveOwner({id:before.queue,auto:[],refreshPending:false});
    }
    return maintainQueue(before,key,seed,mode,manual,server,valid);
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
        replan = true;
        nextCheck = 0;
        clean = 0;
        const song = songs.get(key);
        skipEvents = [...recentSkips(),{at:clock(),lane:song ? radioLane(song,lane) : lane}].slice(-5);
      } else { clean++; skipEvents = []; }
    },
    setTarget(id) {
      if (id === target) return;
      target = id;
      epoch++; observed = ""; nextCheck = 0; lastHeard = "";
      resetSession();
      state("waiting");
    },
    suspend() { epoch++; observed = ""; state("suspended"); },
    endSession() { epoch++; observed = ""; lastHeard = ""; nextCheck = 0; resetSession(); state("waiting"); },
    albumInfo: albumLookup.find,
    albumRevision: albumLookup.revision,
    status:() => ({...status, automatic:ingest?.status(), recentCount:recentKeys.length, lane, clean, skips:recentSkips().length, managedQueue:owner?.id || "", nextLane:status.nextLane || ""}),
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

module.exports = { createPlexDJ, catalog, cursor, createAlbumLookup };
