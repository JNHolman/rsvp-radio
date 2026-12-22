"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { startServer, makePublicDir } = require("../helpers/server-test-helper");
const { createPlexDJ } = require("../../intelligence/plex-dj");

const delay = ms => new Promise(resolve => setTimeout(resolve,ms));

async function fixture(t) {
  const state = { puts:[], refreshes:0, playing:true, queue:"7", items:[1], reads:0, switches:0 };
  const plex = http.createServer((req,res) => {
    const url = new URL(req.url,"http://localhost");
    const route = url.pathname;
    const send = body => res.end(typeof body === "string" ? body : JSON.stringify({MediaContainer:body}));
    if (route === "/player/timeline/poll") return send(
      '<MediaContainer><Timeline type="music" state="' + (state.playing ? "playing" : "paused") +
      '" ratingKey="1" playQueueID="' + state.queue + '" playQueueItemID="11"/></MediaContainer>');
    if (route === "/status/sessions") return send(
      '<MediaContainer><Track ratingKey="1" title="Seed" grandparentTitle="Singer" duration="210000" viewOffset="10000">' +
      '<Player product="Plexamp" machineIdentifier="pi" state="playing"/></Track></MediaContainer>');
    if (route === "/identity") return send({machineIdentifier:"library"});
    if (route === "/playlists") return send({Metadata:[{playlistType:"audio",title:"70s Funk Soul",ratingKey:"44"}]});
    if (route === "/playlists/44/items") {
      state.onLoad?.();
      return send({Metadata:[1,2].map(n => ({type:"track",ratingKey:String(n),grandparentTitle:"Singer"+n,title:"Song"+n}))});
    }
    if (route === "/playQueues/7") {
      if (req.method === "PUT") {
        state.puts.push(url.searchParams.get("uri"));
        state.items.push(2);
        if (state.lostAck) return res.destroy();
      } else state.reads++;
      return send({playQueueID:7, playQueueVersion:state.items.length,playQueueSelectedItemID:11,
        playQueueTotalCount:state.items.length,Metadata:state.items.map(n => ({playQueueItemID:n+10,ratingKey:n}))});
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
    return dj.observe({key:"1",playing:true,mode:"rap",allowed:() => true});
  };
  return { state, base, dj, run };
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
