"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { startServer, makePublicDir } = require("../helpers/server-test-helper");
const { createPlexDJ } = require("../../intelligence/plex-dj");

const delay = ms => new Promise(resolve => setTimeout(resolve,ms));

async function fixture(t) {
  const state = { puts:[], nextModes:[], refreshes:0, playing:true, current:1, queue:"7", items:[1], reads:0, switches:0 };
  const plex = http.createServer((req,res) => {
    const url = new URL(req.url,"http://localhost");
    const route = url.pathname;
    const send = body => res.end(typeof body === "string" ? body : JSON.stringify({MediaContainer:body}));
    if (route === "/player/timeline/poll") return send(
      '<MediaContainer><Timeline type="music" state="' + (state.playing ? "playing" : "paused") +
      '" ratingKey="' + state.current + '" playQueueID="' + state.queue + '" playQueueItemID="' + (state.current+10) + '"/></MediaContainer>');
    if (route === "/status/sessions") return send(
      '<MediaContainer><Track ratingKey="1" title="Seed" grandparentTitle="Singer" duration="210000" viewOffset="10000">' +
      '<Player product="Plexamp" machineIdentifier="pi" state="playing"/></Track></MediaContainer>');
    if (route === "/identity") return send({machineIdentifier:"library"});
    if (route === "/playlists") {
      if (state.failCatalog) {res.statusCode=503;return res.end();}
      return send({Metadata:[{playlistType:"audio",title:"70s Funk Soul",ratingKey:"44"}]});
    }
    if (route === "/playlists/44/items") {
      state.onLoad?.();
      return send({Metadata:[1,2].map(n => ({type:"track",ratingKey:String(n),grandparentTitle:"Singer"+n,title:"Song"+n}))});
    }
    if (route === "/playQueues/7") {
      if (req.method === "PUT") {
        state.puts.push(url.searchParams.get("uri"));
        const next = url.searchParams.get("next");
        state.nextModes.push(next);
        const key = Number(url.searchParams.get("uri").split("/").pop());
        if (next === "1") state.items.splice(state.items.indexOf(state.current)+1,0,key); else state.items.push(key);
        if (state.advanceOnPut) {state.current=key;state.advanceOnPut=false;}
        if (state.lostAck) return res.destroy();
      } else state.reads++;
      return send({playQueueID:7, playQueueVersion:state.items.length,playQueueSelectedItemID:state.current+10,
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
  const dj = createPlexDJ({base,player:base,target:"pi",token:"test",getRecords:() => ({}),clock:() => now});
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

test("existing tracks survive and a lost append acknowledgement cannot duplicate a track", async t => {
  const {state,run} = await fixture(t);
  state.items.push(3);
  await run();
  assert.equal(state.puts.length,0);
  state.items = [1];
  state.lostAck = true;
  await run();
  state.items = [1];
  await run();
  assert.equal(state.puts.length,1);
});

test("Radio inserts before the original source queue but respects manually queued Up Next", async t => {
  const {state,run} = await fixture(t);
  state.source = "library://library/item/%2Flibrary%2Fmetadata%2F1";
  state.items = [1,3];
  state.added = 13;
  await run();
  assert.equal(state.puts.length,0);
  state.added = undefined;
  await run();
  assert.deepEqual(state.items,[1,2,3]);
  assert.deepEqual(state.nextModes,["1"]);
  assert.equal(state.refreshes,1);
  await run();
  assert.equal(state.puts.length,1);
});

test("lost acknowledgement is verified on the next poll and refresh can be recovered", async t => {
  const {state,run} = await fixture(t);
  state.lostAck = true;
  await run();
  assert.equal(state.puts.length,1);
  assert.equal(state.refreshes,0);
  await run();
  assert.equal(state.puts.length,1);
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

test("temporary catalog refresh failure preserves a usable known-good library", async t => {
  const {state,dj,run,advance} = await fixture(t);
  await run();
  state.current = 2;
  state.failCatalog = true;
  advance(31*60000);
  await run();
  assert.equal(dj.status().catalog,"stale");
  assert.equal(state.puts.length,2);
  assert.equal(state.items.at(-1),1);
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
