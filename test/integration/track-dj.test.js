"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { startServer, makePublicDir } = require("../helpers/server-test-helper");
const { createPlexDJ, createAlbumLookup } = require("../../intelligence/plex-dj");

const delay = ms => new Promise(resolve => setTimeout(resolve,ms));

async function fixture(t, djOptions = {}) {
  const state = { puts:[], nextModes:[], refreshes:0, playing:true, current:1, queue:"7", items:[1], reads:0, switches:0, catalogTracks:[1,2], adopts:[], parameters:[], deletes:[] };
  const plex = http.createServer((req,res) => {
    const url = new URL(req.url,"http://localhost");
    const route = url.pathname;
    const send = body => res.end(typeof body === "string" ? body : JSON.stringify({MediaContainer:body}));
    if (route === "/resources" && state.receiverId) {
      state.discoveryRequests = (state.discoveryRequests || 0) + 1;
      if (state.discoveryUnavailable) { res.statusCode=503; return res.end(); }
      return send(`<MediaContainer size="1"><Player product="Plexamp" machineIdentifier="${state.receiverId}"/></MediaContainer>`);
    }
    if (route.startsWith("/player/") && state.receiverId) {
      const target = url.searchParams.get("X-Plex-Target-Client-Identifier");
      (state.targets ||= []).push(target);
      if (target !== state.receiverId) { res.statusCode=404; return res.end(); }
    }
    if (route === "/player/timeline/poll") return send(
      '<MediaContainer><Timeline type="music" state="' + (state.playing ? "playing" : "paused") +
      '" ratingKey="' + state.current + '" time="35000" duration="210000" repeat="' + (state.repeat||0) + '" shuffle="' + (state.shuffle||0) + '"' +
      (state.noQueue ? ' containerKey="/library/metadata/'+state.current+'"' : ' playQueueID="'+state.queue+'" playQueueItemID="'+(state.current+10)+'"') + '/></MediaContainer>');
    if (route === "/status/sessions") return send(
      '<MediaContainer><Track ratingKey="' + (state.receiverId ? state.current : 1) + '" title="Seed" grandparentTitle="Singer" duration="210000" viewOffset="10000">' +
      '<Player product="Plexamp" machineIdentifier="' + (state.receiverId || 'pi') + '" state="playing"/></Track></MediaContainer>');
    if (route === "/identity") return send({machineIdentifier:"library"});
    if (route === "/playlists") {
      if (state.failCatalog) {res.statusCode=503;return res.end();}
      return send({Metadata:[{playlistType:"audio",title:"70s Funk Soul",ratingKey:"44"}]});
    }
    if (route === "/playlists/44/items") {
      state.onLoad?.();
      return send({Metadata:state.catalogTracks.map(n => state.metadata?.[n] || ({type:"track",ratingKey:String(n),grandparentTitle:"Singer"+n,title:"Song"+n}))});
    }
    if (route.startsWith("/library/metadata/")) return send({Metadata:[state.metadata?.[Number(route.split("/").pop())]].filter(Boolean)});
    if (route === "/playQueues" && req.method === "POST") {
      state.switches++;
      state.prepared=[Number(url.searchParams.get("key").split("/").pop())];
      state.onCreate?.();
      return send({playQueueID:8,playQueueSelectedItemID:state.current+10,playQueueSelectedItemOffset:0,
        playQueueTotalCount:1,Metadata:state.prepared.map(n=>({ratingKey:n,playQueueItemID:n+10}))});
    }
    if (route === "/playQueues/8" && state.queue!=="8" && state.prepared) {
      if (req.method==="PUT") state.prepared.push(Number(url.searchParams.get("uri").split("/").pop()));
      return send({playQueueID:8,playQueueSelectedItemID:state.prepared[0]+10,playQueueSelectedItemOffset:0,
        playQueueTotalCount:state.prepared.length,Metadata:state.prepared.map(n=>({ratingKey:n,playQueueItemID:n+10}))});
    }
    if (route === "/player/playback/playMedia") {
      state.switches++;
      state.adopts.push({offset:url.searchParams.get("offset"),key:url.searchParams.get("key"),containerKey:url.searchParams.get("containerKey")});
      state.original=state.items.slice();
      state.queue="8";state.noQueue=false;state.items=state.prepared;state.added=undefined;
      return send("<MediaContainer/>");
    }
    if (route === "/player/playback/setParameters") {
      state.parameters.push({repeat:url.searchParams.get("repeat"),shuffle:url.searchParams.get("shuffle")});
      state.repeat=0;state.shuffle=0;
      return send("<MediaContainer/>");
    }
    if (req.method==="DELETE" && route.startsWith("/playQueues/"+state.queue+"/items/")) {
      const item=Number(route.split("/").pop())-10;
      assert.notEqual(item,state.current);
      state.deletes.push(item);
      state.items=state.items.filter(n=>n!==item);
      return send({});
    }
    if (route === "/playQueues/7" || route === "/playQueues/8" && state.queue==="8") {
      if (req.method === "PUT") {
        state.puts.push(url.searchParams.get("uri"));
        const next = url.searchParams.get("next");
        state.nextModes.push(next);
        const key = Number(url.searchParams.get("uri").split("/").pop());
        if (next === "1") state.items.splice(state.items.indexOf(state.current)+1,0,key); else state.items.push(key);
        if (state.advanceOnPut) {state.current=key;state.advanceOnPut=false;}
        if (state.lostAck) return res.destroy();
      } else state.reads++;
      return send({playQueueID:Number(state.queue), playQueueVersion:state.items.length,playQueueSelectedItemID:state.current+10,
        playQueueSelectedItemOffset:state.items.indexOf(state.current),playQueueTotalCount:state.items.length,playQueueSourceURI:state.source,playQueueLastAddedItemID:state.added,Metadata:state.items.map(n => ({playQueueItemID:n+10,ratingKey:n}))});
    }
    if (route === "/player/playback/refreshPlayQueue") state.refreshes++;
    if (route === "/player/playback/playMedia" || (route === "/playQueues" && req.method === "POST")) state.switches++;
    return send("<MediaContainer/>");
  });
  await new Promise(resolve => plex.listen(0,"127.0.0.1",resolve));
  const base = "http://127.0.0.1:" + plex.address().port;
  t.after(() => { plex.closeAllConnections(); plex.close(); });
  let now = Date.now();
  const dj = createPlexDJ({base,player:base,target:"pi",token:"test",getRecords:() => ({}),clock:() => now,...djOptions});
  const run = () => {
    now += 20000;
    return dj.observe({key:String(state.current),playing:true,mode:"rap",allowed:() => true});
  };
  return { state, base, dj, run, advance:ms => { now += ms; } };
}

test("a live RSVP poll adds a compatible track without replacing the phone queue", async t => {
  const {state,base} = await fixture(t);
  const server = await startServer({
    PUBLIC_DIR:makePublicDir({withAssets:true}), PLEX_BASE:base, PLEXAMP_BASE:base,
    PLEX_TARGET_CLIENT_IDENTIFIER:"pi", RSVP_TRACK_DJ:"1", POLL_MS:"150", POLL_TIMEOUT_MS:"1500",
    PLAYLIST_LOFI:"100",PLAYLIST_LOUNGE:"101",PLAYLIST_RAP:"102",PLAYLIST_RNB:"103",
  });
  try {
    for (let i=0; i<50 && !state.refreshes; i++) await delay(100);
    const snapshot = await (await fetch(server.baseUrl+"/state")).json();
    assert.equal(snapshot.trackDJ.size,2);
    assert.equal(snapshot.trackDJ.method,"local");
    assert.deepEqual(state.puts,["server://library/com.plexapp.plugins.library/library/metadata/2"]);
    assert.equal(state.refreshes,1);
    assert.equal(state.switches,0);
    assert.equal(snapshot.media.ratingKey,"1");
  } finally { await server.stop(); }
});

test("local Plexamp discovery replaces stale IDs and refreshes DJ commands without a restart", async t => {
  const {state,base} = await fixture(t);
  state.receiverId = "replacement-pi";
  const server = await startServer({
    PUBLIC_DIR:makePublicDir({withAssets:true}), PLEX_BASE:base, PLEXAMP_BASE:base,
    PLEXAMP_CLIENT_IDENTIFIER:"old-pi", RSVP_TRACK_DJ:"1", POLL_MS:"150", POLL_TIMEOUT_MS:"1500",
  });
  async function until(predicate) {
    for (let i=0; i<100 && !predicate(); i++) await delay(100);
    assert.ok(predicate());
  }
  try {
    await until(() => state.refreshes >= 1);
    assert.equal((await (await fetch(server.baseUrl+"/state")).json()).media.ratingKey,"1");
    assert.ok(state.targets.length > 0);
    assert.ok(state.targets.every(id => id === "replacement-pi"));
    // A healthy player must not be rediscovered on the old five-second timer.
    await delay(5500);
    assert.equal(state.discoveryRequests,1);
    const initial = state.targets.length;
    const recoveryStart = Date.now();
    state.receiverId = "reclaimed-pi";
    state.current = 2;
    state.catalogTracks.push(3);
    await until(() => state.targets.slice(initial).includes("reclaimed-pi"));
    const recovered = await (await fetch(server.baseUrl+"/state")).json();
    assert.equal(recovered.media.ratingKey,"2");
    assert.ok(Date.now()-recoveryStart < 4500, "mismatch triggers immediate discovery");
    assert.equal(state.discoveryRequests,2);
    assert.ok(!state.targets.includes("old-pi"));
    assert.ok(!state.targets.slice(state.targets.indexOf("reclaimed-pi")).includes("replacement-pi"));
  } finally { await server.stop(); }
});

test("manual additions, queue replacement, pause and TV takeover cancel pending selection", async t => {
  for (const action of ["manual","queue","paused","tv"]) {
    const {state,dj,run} = await fixture(t);
    state.onLoad = () => {
      if (action === "manual") state.items.push(3);
      if (action === "queue") state.queue = "9";
      if (action === "paused") state.playing = false;
      if (action === "tv") dj.suspend();
    };
    await run();
    assert.deepEqual(state.puts,[],action);
  }
});

test("explicit requests keep priority when Radio extends a request-only queue", async t => {
  const {state,run}=await fixture(t);
  state.items=[1,3];state.added=13;
  await run();
  assert.deepEqual(state.items,[1,3,2]);
  assert.equal(state.switches,0);
  assert.equal(state.refreshes,1);
});

test("playlist playback adopts a three-song DJ queue and retains explicitly added requests", async t => {
  const {state,run,dj}=await fixture(t);
  state.catalogTracks=[1,2,4,5,6,7];
  state.source="library://library/item/%2Fplaylists%2F90";
  state.items=[1,3,98,99];state.added=13;
  await run();
  assert.deepEqual(state.original,[1,3,98,99]);
  assert.equal(state.items.length,5);
  assert.deepEqual(state.items.slice(0,2),[1,3]);
  assert.ok(state.items.slice(2).every(key=>state.catalogTracks.includes(key)));
  assert.equal(new Set(state.items).size,5);
  assert.equal(dj.status().planned,3);
  assert.equal(state.adopts.length,1);
  assert.equal(state.adopts[0].offset,"35000");
  await run();
  assert.equal(state.adopts.length,1);
  assert.equal(state.items.length,5);
});

test("lost acknowledgement is reconciled without duplicate appends", async t => {
  const {state,run}=await fixture(t);
  state.lostAck=true;
  await run();
  assert.equal(state.puts.length,1);
  await run();
  assert.equal(state.puts.length,1);
  assert.deepEqual(state.items,[1,2]);
  assert.equal(state.refreshes,1);
});

test("session feedback expires, clean plays reset skip streak, and a confirmed stop resets direction", async t => {
  const {dj,run,advance} = await fixture(t);
  await run();
  dj.feedback(true); dj.feedback(true);
  assert.equal(dj.status().skips,2);
  advance(600001);
  assert.equal(dj.status().skips,0);
  dj.feedback(true);
  dj.feedback(false);
  assert.equal(dj.status().skips,0);
  assert.equal(dj.status().clean,1);
  dj.feedback(true);
  dj.endSession();
  assert.equal(dj.status().skips,0);
  assert.equal(dj.status().clean,0);
  assert.equal(dj.status().lane,"");
});

test("a rapid skip to the selected song before acknowledgement retains skip feedback", async t => {
  const {state,dj,run} = await fixture(t);
  state.advanceOnPut = true;
  await run();
  assert.equal(state.current,2);
  dj.feedback(true,"1");
  await run();
  assert.equal(dj.status().skips,1);
});

test("temporary catalog refresh failure preserves a usable known-good queue without repeating", async t => {
  const {state,dj,run,advance}=await fixture(t);
  state.catalogTracks=[1,2,3];
  await run();
  state.current=state.items[1];const remaining=state.items[2];
  state.failCatalog=true;
  advance(31*60000);
  await run();
  assert.equal(dj.status().catalog,"stale");
  assert.equal(state.puts.length,2);
  assert.equal(state.items.at(-1),remaining);
});

test("an idle catalog automatically ingests new playlist recordings without touching curated profiles", async t => {
  const fs=require("node:fs"), os=require("node:os"), path=require("node:path");
  const {createMusicIngest}=require("../../intelligence/music-ingest");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"rsvp-idle-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const profiles=path.join(root,"neighborhoods.json");
  const tracks=[1,2].map(n=>{
    const file=path.join(root,"song"+n+".mp3");fs.writeFileSync(file,"fixture");
    return {type:"track",ratingKey:String(n),title:"Song"+n,grandparentTitle:"Singer"+n,Media:[{Part:[{file}]}]};
  });
  const curated=[{key:"1",path:"song1.mp3",title:"Song1",artist:"Singer1",family:"rnb",era:2020,neighborhoods:["Slow Jams"],bpm:77}];
  fs.writeFileSync(profiles,JSON.stringify(curated));
  let now=Date.now(), count=1, analyzed=[];
  const dj=createPlexDJ({base:"http://localhost",player:"http://localhost",target:"pi",token:"fixture",profiles,musicRoot:root,clock:()=>now,getRecords:()=>({}),
    ingestFactory:options=>createMusicIngest({...options,inspect:async file=>{analyzed.push(path.basename(file));return{probed:true,tags:{rsvp_neighborhoods:"R&B Party / Uptempo"},bpm:100,bpmEvidence:"embedded audio BPM"};}}),
    fetchImpl:async url=>{const route=new URL(url).pathname;
      const body=route==="/playlists"?{Metadata:[{title:"2020sR&B",playlistType:"audio",ratingKey:"44",leafCount:count}]}:
        route==="/playlists/44/items"?{Metadata:tracks.slice(0,count),totalSize:count}:null;
      assert.ok(body,route);
      return {ok:true,json:async()=>({MediaContainer:body})};
    }});
  const idle=()=>dj.observe({key:"",mode:"lounge",playing:false,allowed:()=>false});
  async function until(predicate){ for(let i=0;i<100&&!predicate();i++)await delay(10);assert.ok(predicate()); }
  idle();
  await until(()=>dj.status().matched===1);
  assert.deepEqual(analyzed,[]);
  count=2;now+=31*60000;idle();
  await until(()=>dj.status().matched===2 && dj.status().automatic.pending===0);
  assert.equal(dj.status().bpm,2);
  assert.deepEqual(analyzed,["song2.mp3"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(profiles,"utf8")),curated);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,"neighborhoods-auto.json"),"utf8"))[0].key,"2");
});

test("an automatic playlist queue without a source URI is adopted instead of left in Up Next", async t => {
  const {state,run,dj}=await fixture(t);
  state.items=[1,3];state.added=0;
  state.repeat=1;state.shuffle=1;
  await run();
  assert.deepEqual(state.items,[1,2]);
  assert.deepEqual(state.original,[1,3]);
  assert.deepEqual(state.parameters,[{repeat:"0",shuffle:"0"}]);
  assert.equal(dj.status().state,"queued");
  assert.equal(state.adopts.length,1);
});

test("queue-less single-track playback adopts a verified two-track queue at the current offset once", async t => {
  const {state,run,dj}=await fixture(t);
  state.noQueue=true;
  await run();
  assert.equal(dj.status().state,"waiting_for_single_song_queue");
  assert.equal(state.switches,0);
  await run();
  assert.deepEqual(state.adopts,[{offset:"35000",key:"/library/metadata/1",containerKey:"/playQueues/8?window=200&own=1"}]);
  assert.deepEqual(state.items,[1,2]);
  assert.equal(dj.status().state,"queued");
  await run();
  assert.equal(state.adopts.length,1);
});

test("a pause during queue creation must not restart playback", async t => {
  const {state,run}=await fixture(t);
  state.noQueue=true;
  state.onCreate=()=>{state.playing=false;};
  await run();await run();
  assert.equal(state.adopts.length,0);
});

test("a fresh DJ process excludes the previously played track and its queue history survives stop", async t => {
  let saved=[];
  const {state,dj,run}=await fixture(t,{recent:["2"],onRecentChanged:keys=>{saved=keys;}});
  state.catalogTracks=[1,2,3];
  await run();
  assert.deepEqual(state.items,[1,3]);
  assert.deepEqual(saved,["2","1"]);
  dj.endSession();
  state.current=3;state.items=[3];
  await run();
  assert.deepEqual(saved,["2","1","3"]);
  assert.equal(state.puts.length,1);
  assert.equal(dj.status().state,"no_compatible_track");
});

test("a song selected from the music folders but not a playlist seeds DJ Intelligence", async t => {
  const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
  const {createMusicIngest}=require("../../intelligence/music-ingest");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"rsvp-seed-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const profiles=path.join(root,"neighborhoods.json");
  fs.writeFileSync(profiles,"[]");
  const folder=path.join(root,"70s ","R&B");fs.mkdirSync(folder,{recursive:true});
  const file=path.join(folder,"seed.mp3");fs.writeFileSync(file,"fixture");
  const {state,run,dj}=await fixture(t,{profiles,musicRoot:root,
    ingestFactory:options=>createMusicIngest({...options,inspect:async()=>({probed:true,tags:{rsvp_neighborhoods:"Soul Sessions"},bpm:90})})});
  state.current=9;state.items=[9];
  state.metadata={9:{ratingKey:"9",type:"track",title:"Seed",grandparentTitle:"Artist",Media:[{Part:[{file}]}]}};
  await run();
  assert.equal(dj.status().size,3);
  assert.equal(state.puts.length,2);
  assert.deepEqual(state.items.slice(1).sort((a,b)=>a-b),[1,2]);
  assert.equal(dj.status().planned,2);
});

test("Radio fills three real upcoming songs, replans after a skip and puts manual requests first", async t => {
  const {state,run,dj}=await fixture(t);
  state.catalogTracks=Array.from({length:12},(_,i)=>i+1);
  await run();
  assert.equal(state.items.length,4);
  assert.equal(new Set(state.items).size,4);
  assert.equal(dj.status().planned,3);
  assert.equal(state.refreshes,1);
  const initial=state.items.slice();
  state.current=initial[1];
  dj.feedback(true,"1");
  await run();
  assert.deepEqual(state.deletes.slice(0,2),initial.slice(2));
  assert.equal(state.items.slice(state.items.indexOf(state.current)+1).length,3);
  assert.equal(dj.status().planned,3);
  const oldAuto=state.items.slice(state.items.indexOf(state.current)+1);
  state.items.push(99);state.added=109;
  await run();
  assert.equal(state.items[state.items.indexOf(state.current)+1],99);
  assert.ok(oldAuto.every(key=>state.deletes.includes(key)));
  assert.equal(dj.status().planned,3);
  assert.equal(dj.status().upcoming[0].source,"manual");
  assert.equal(new Set(state.items).size,state.items.length);
});

test("a restarted DJ recognizes its previous queue without replacing the receiver or repeating the preview", async t => {
  let saved;
  const {state,base,run}=await fixture(t,{onQueueChanged:value=>{saved=value;}});
  state.catalogTracks=[1,2,3,4,5,6];
  await run();
  assert.equal(saved.auto.length,3);
  const previous=state.items.slice();
  const dj=createPlexDJ({base,player:base,target:"pi",token:"test",getRecords:()=>({}),managedQueue:saved,recent:["1"]});
  await dj.observe({key:"1",playing:true,mode:"rap",allowed:()=>true});
  assert.deepEqual(state.items,previous);
  assert.equal(state.switches,0);
  assert.equal(dj.status().planned,3);
});

test("video art misses search the owned Plex catalog without delaying playback", async () => {
  const queries = [];
  const lookup = createAlbumLookup(async (path, params) => {
    assert.equal(path, "/hubs/search");
    queries.push(params.query);
    return {Hub:[{Metadata:[{type:"track",ratingKey:"17",title:"U Know What’s Up",
      grandparentTitle:"Donell Jones",parentTitle:"Where I Wanna Be",parentThumb:"/library/metadata/17/thumb"}]}]};
  }, () => []);
  assert.equal(lookup.find("Donell Jones ft. Lisa Left Eye Lopes","U Know What's Up (Dirty)"),null);
  assert.equal(lookup.find("Donell Jones ft. Lisa Left Eye Lopes","U Know What's Up (Dirty)"),null);
  await delay(10);
  assert.deepEqual(queries,["Know What"]);
  assert.deepEqual(lookup.find("Donell Jones ft. Lisa Left Eye Lopes","U Know What's Up (Dirty)"),
    {album:"Where I Wanna Be",thumb:"/library/metadata/17/thumb",title:"U Know What’s Up"});
  assert.equal(lookup.revision(),1);
});
