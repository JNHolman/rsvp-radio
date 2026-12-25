"use strict";
// Verifies the admin-triggered local video mode end-to-end against a stub that
// plays BOTH the Plex (:32400) and Plexamp (:32500) roles. PLEX_BASE and
// PLEXAMP_BASE both point at the stub; it routes by path.

const test   = require("node:test");
const assert = require("node:assert");
const http   = require("node:http");
const { startServer, makePublicDir } = require("../helpers/server-test-helper");
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function makeStub(extraPlaylists = "", videoCount = 2, uniqueByPlaylist = false) {
  const state = { plexampPlaying: false };
  const srv = http.createServer((req, res) => {
    const u = req.url || "";
    if (u.startsWith("/status/sessions")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="0"></MediaContainer>');
    }
    if (u.startsWith("/library/metadata/")) {
      const rk = u.split("/library/metadata/")[1].split("?")[0];
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end(`<MediaContainer size="1"><Track ratingKey="${rk}" title="Clip ${rk}" grandparentTitle="Real Artist ${rk}" parentTitle="Real Album" thumb="/library/x/${rk}"/></MediaContainer>`);
    }
    if (u.startsWith("/playlists/") && u.includes("/items")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      if (videoCount > 2) {
        const offset = uniqueByPlaylist ? Number(u.split("/")[2])*100 : 200;
        return res.end('<MediaContainer size="'+videoCount+'">'+Array.from({length:videoCount},(_,i)=>
        '<Video ratingKey="'+(offset+1+i)+'" title="Clip '+(offset+1+i)+'"><Media><Part file="/tmp/Artist '+(offset+i)+' - Track '+i+'.mp4"/></Media></Video>').join("")+'</MediaContainer>');
      }
      return res.end(
        '<MediaContainer size="2">' +
        '<Video ratingKey="201" title="Clip One"><Media><Part file="/tmp/a.mp4"/></Media></Video>' +
        '<Video ratingKey="202" title="Clip Two"><Media><Part file="/tmp/b.mp4"/></Media></Video>' +
        '</MediaContainer>');
    }
    if (u.startsWith("/playlists")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end(
        '<MediaContainer size="3">' +
        '<Playlist ratingKey="41" title="WRAP Videos" playlistType="video" smart="0"/>' +
        '<Playlist ratingKey="42" title="RAP Videos" playlistType="video" smart="0"/>' +
        '<Playlist ratingKey="36" title="All Music" playlistType="audio" smart="1"/>' +
        extraPlaylists + '</MediaContainer>');
    }
    if (u.includes("/player/playback/pause")) { res.writeHead(200); return res.end("ok"); }
    if (u.includes("/player/playback/play"))  { res.writeHead(200); return res.end("ok"); }
    if (u.includes("/player/timeline/poll")) {
      const st = state.plexampPlaying ? "playing" : "paused";
      res.writeHead(200, { "Content-Type": "text/xml" });
      return res.end(`<MediaContainer><Timeline type="music" state="${st}" ratingKey="100"/></MediaContainer>`);
    }
    res.writeHead(404); res.end();
  });
  return { srv, state };
}

test("video mode: list playlists, play, auto-advance, and Plexamp override", async () => {
  const { srv, state } = makeStub();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const server = await startServer({
    PUBLIC_DIR:   makePublicDir({ withAssets: true }),
    PLEX_BASE:    base,
    PLEXAMP_BASE: base,
    POLL_MS:      "200",
    PLEXAMP_CLIENT_IDENTIFIER: "vid-test-client",
  });

  try {
    // 1. Video playlists are listed (video type only)
    let r = await fetch(`${server.baseUrl}/admin/video-playlists`);
    let j = await r.json();
    assert.equal(j.ok, true);
    assert.deepEqual(j.playlists.map(p => p.ratingKey).sort(), ["41", "42"]);

    r = await fetch(`${server.baseUrl}/admin/video/play/42`, { method: "POST" });
    assert.equal((await r.json()).mode, "rap");

    r = await fetch(`${server.baseUrl}/admin/video/play/41`, { method: "POST" });
    j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.clips, 2);
    assert.equal(j.mode, "lounge", "legacy WRAP Videos belongs to Lounge");

    await delay(400); // let a poll run
    let st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(st.media.type, "video");
    assert.equal(st.media.mediaUrl, "/media/201", "first clip is active");
    assert.equal(st.media.artist, "Real Artist 201", "video card shows real clip metadata, not playlist name");
    assert.equal(st.media.artUrl, "", "video thumbnail is not album artwork without a verified music match");
    assert.equal(st.media.album, "", "playlist name is not an album");

    const firstPlaybackId = st.media.playbackId;
    assert.ok(firstPlaybackId);
    // 3. Clip ends → server advances to clip two
    await fetch(`${server.baseUrl}/api/log`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "ended", mediaUrl: "/media/201", playbackId: firstPlaybackId }),
    });
    await delay(400);
    st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(st.media.mediaUrl, "/media/202", "advanced to second clip");

    // Return to the same media: a stale event from its previous play must not advance it.
    await fetch(`${server.baseUrl}/admin/video/prev`, { method: "POST" });
    await delay(400);
    st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(st.media.mediaUrl, "/media/201");
    assert.notEqual(st.media.playbackId, firstPlaybackId);
    await fetch(`${server.baseUrl}/api/log`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "ended", mediaUrl: "/media/201", playbackId: firstPlaybackId }),
    });
    await delay(400);
    st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(st.media.mediaUrl, "/media/201", "old occurrence cannot advance the replay");

    const post = (path, body = {}) => fetch(server.baseUrl + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const getQueue = async () => (await fetch(server.baseUrl + "/admin/video/queue")).json();
    let q = await getQueue();
    assert.equal(q.active, true);
    const progress = { ratingKey: "201", playbackId: q.playbackId, positionMs: 12000, durationMs: 60000 };
    assert.equal((await post("/api/video-progress", progress)).status, 200);
    q = await getQueue();
    assert.equal(q.positionMs, 12000);
    assert.equal((await post("/admin/video/seek", { playbackId: q.playbackId, positionMs: 30000 })).status, 200);
    assert.equal((await getQueue()).positionMs, 30000);
    assert.equal((await (await post("/api/video-progress", progress)).json()).ignored, true, "pre-seek telemetry cannot overwrite the target");
    await delay(400);
    st = await (await fetch(server.baseUrl + "/state")).json();
    assert.ok(st.media.seek?.id);
    await post("/api/video-progress", { ...progress, seekId: st.media.seek.id, positionMs: 30000 });
    assert.equal((await getQueue()).positionMs, 30000);
    assert.equal((await post("/admin/video/queue", { action: "next", revision: q.revision, playlistKey: "42", ratingKey: "202" })).status, 200);
    q = await getQueue();
    assert.equal(q.clips.length, 3);
    assert.equal(q.clips[1].manual, true);
    assert.equal((await post("/admin/video/queue", { action: "remove", revision: q.revision - 1, index: 2 })).status, 409);
    assert.equal((await post("/admin/video/queue", { action: "remove", revision: q.revision, index: 2 })).status, 200);
    assert.equal((await post("/admin/video/pause")).status, 200);
    assert.equal((await getQueue()).paused, true);
    assert.equal((await post("/admin/video/stop")).status, 200);
    q = await getQueue();
    assert.equal(q.owner, "tv");
    assert.equal(q.active, false);
    assert.equal(q.clips.length, 2);
    assert.equal((await post("/admin/video/resume")).status, 200);
    q = await getQueue();
    assert.equal(q.active, true);
    assert.equal(q.positionMs, 30000);
    assert.notEqual(q.playbackId, progress.playbackId);

    // 4. Plexamp starts playing → video mode exits (music wins, sticky)
    state.plexampPlaying = true;
    await delay(500);
    st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.notEqual(st.media.type, "video", "Plexamp override exits video mode");
  } finally {
    await server.stop();
    await new Promise((r) => srv.close(r));
  }
});

test("manual admin video may play outside the current block and does not expire at a clock boundary", async () => {
  const timeblocks = require("../../shared/timeblocks");
  const modes = ["lofi", "lounge", "rap", "rnb"];
  const currentMode = timeblocks.blockModeForDate(new Date());
  const manualMode = modes.find((m) => m !== currentMode);
  const titleByMode = {
    lofi: "LoFi Videos",
    lounge: "Lounge Videos",
    rap: "Rap Videos",
    rnb: "R&B Videos",
  };

  const srv = http.createServer((req, res) => {
    const u = req.url || "";
    if (u.startsWith("/status/sessions")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="0"></MediaContainer>');
    }
    if (u.startsWith("/playlists/99/items")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="1"><Video ratingKey="901" title="Manual Clip"><Media><Part file="/tmp/manual.mp4"/></Media></Video></MediaContainer>');
    }
    if (u.startsWith("/playlists")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end(`<MediaContainer size="1"><Playlist ratingKey="99" title="${titleByMode[manualMode]}" playlistType="video"/></MediaContainer>`);
    }
    if (u.startsWith("/library/metadata/901")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="1"><Track ratingKey="901" title="Manual Clip" grandparentTitle="Manual Artist" thumb="/library/x/901"/></MediaContainer>');
    }
    if (u.includes("/player/timeline/poll")) {
      res.writeHead(200, { "Content-Type": "text/xml" });
      return res.end('<MediaContainer><Timeline type="music" state="paused"/></MediaContainer>');
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    PLEX_BASE: base,
    PLEXAMP_BASE: base,
    POLL_MS: "200",
    PLEXAMP_CLIENT_IDENTIFIER: "manual-video-client",
  });

  try {
    const r = await fetch(`${server.baseUrl}/admin/video/play/99`, { method: "POST" });
    assert.equal(r.status, 200, "explicit admin video selection must bypass the current block");
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.mode, manualMode);
    assert.equal(body.manualUntil, 0, "manual video selection has no clock expiry");

    const st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(st.media.type, "video");
    assert.equal(st.mode.current, manualMode);
    assert.equal(st.mode.source, "manual");
    assert.equal(st.mode.manualExpiresAt, body.manualUntil);
  } finally {
    await server.stop();
    await new Promise((r) => srv.close(r));
  }
});

test("Radio-to-TV handoff waits for Plexamp pause to settle before arming Radio takeover", async () => {
  let pauseCalls = 0;
  let settlePolls = 0;
  let explicitRadioRestart = false;

  const srv = http.createServer((req, res) => {
    const u = req.url || "";
    if (u.startsWith("/status/sessions")) {
      // Deliberately empty: takeover must use the direct Plexamp receiver state,
      // not stale/absent PMS session data.
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="0"></MediaContainer>');
    }
    if (u.startsWith("/playlists/41/items")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="1"><Video ratingKey="201" title="Clip One"><Media><Part file="/tmp/a.mp4"/></Media></Video></MediaContainer>');
    }
    if (u.startsWith("/playlists")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="1"><Playlist ratingKey="41" title="Rap Videos" playlistType="video"/></MediaContainer>');
    }
    if (u.startsWith("/library/metadata/201")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="1"><Track ratingKey="201" title="Clip One" grandparentTitle="Artist" thumb="/library/x/201"/></MediaContainer>');
    }
    if (u.includes("/player/playback/pause")) {
      pauseCalls += 1;
      settlePolls = 0;
      res.writeHead(200);
      return res.end("ok");
    }
    if (u.includes("/player/timeline/poll")) {
      let state = "playing";
      if (explicitRadioRestart) {
        state = "playing";
      } else if (pauseCalls > 0) {
        // Simulate the real receiver lag: three direct polls still report the
        // old playing state after Pause, then the receiver settles to paused.
        state = settlePolls++ < 3 ? "playing" : "paused";
      }
      res.writeHead(200, { "Content-Type": "text/xml" });
      return res.end(`<MediaContainer><Timeline type="music" state="${state}" ratingKey="100"/></MediaContainer>`);
    }
    if (u.includes("/player/playback/play")) {
      res.writeHead(200); return res.end("ok");
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    PLEX_BASE: base,
    PLEXAMP_BASE: base,
    POLL_MS: "100",
    PLEXAMP_CLIENT_IDENTIFIER: "handoff-client",
  });

  try {
    const r = await fetch(`${server.baseUrl}/admin/video/play/41`, { method: "POST" });
    assert.equal(r.status, 200);
    assert.equal(pauseCalls, 1, "TV takeover must send one direct Plexamp pause");

    await delay(350);
    let st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(st.media.type, "video",
      "residual playing reports from RSVP's own pause must not immediately kill TV");

    explicitRadioRestart = true;
    await delay(350);
    st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.notEqual(st.media.type, "video",
      "a new Plexamp playing transition after takeover is armed must reclaim the room for Radio");
  } finally {
    await server.stop();
    await new Promise((r) => srv.close(r));
  }
});

test("curated video titles have stable programming families and stale Radio IDs are visible", async () => {
  const curated = [
    ["51", "90s Hits", "lounge"],
    ["52", "90s Slow Jams", "rnb"],
    ["53", "2000s Hits", "lounge"],
    ["54", "Cookout Hits", "lounge"],
    ["55", "Game Night", "rap"],
  ];
  const { srv } = makeStub(curated.map(([key, title]) =>
    '<Playlist ratingKey="' + key + '" title="' + title + '" playlistType="video"/>').join(""));
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }), PLEX_BASE: base, PLEXAMP_BASE: base,
    PLEXAMP_CLIENT_IDENTIFIER: "curated-tv", POLL_MS: "200",
    PLAYLIST_LOFI: "36", PLAYLIST_LOUNGE: "999",
  });
  try {
    await fetch(server.baseUrl + "/admin/video-playlists");
    let snapshot = await (await fetch(server.baseUrl + "/state")).json();
    assert.deepEqual(snapshot.configHealth.playlistAvailability.missing, ["lounge"]);
    for (const [key, title, mode] of curated) {
      const r = await fetch(server.baseUrl + "/admin/video/play/" + key, { method: "POST" });
      const body = await r.json();
      assert.equal(r.status, 200, title);
      assert.equal(body.mode, mode, title);
    }
    const prior = await (await fetch(server.baseUrl + "/admin/video/queue")).json();
    const legacy = await fetch(server.baseUrl + "/admin/video/queue", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "settings", revision: prior.revision, repeat: "off", shuffle: true, adaptive: false }),
    });
    assert.equal(legacy.status, 200);
    const auto = await fetch(server.baseUrl + "/admin/video/dj", { method: "POST" });
    assert.equal(auto.status, 200);
    const queue = await (await fetch(server.baseUrl + "/admin/video/queue")).json();
    assert.equal(queue.autoProgram, true);
    assert.equal(queue.adaptive, true);
    assert.equal(queue.repeat, "all");
    assert.equal(queue.shuffle, false);
    assert.ok(curated.some(([key]) => key === queue.playlistKey), "Auto DJ uses a curated video playlist");
    assert.ok(queue.daypart && queue.neighborhood);
    const neighborhood = await fetch(server.baseUrl + "/admin/video/play/51", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoProgram: true }),
    });
    assert.equal(neighborhood.status, 200);
    const started = await (await fetch(server.baseUrl + "/admin/video/queue")).json();
    assert.equal(started.autoProgram, true);
    assert.equal(started.adaptive, true);
    assert.ok(started.clips.length >= 1 && started.clips.length <= 2);
    assert.equal(started.playlistKey, "51");
    assert.ok(started.manualUntil > Date.now()+3.9*60*60*1000, "explicit neighborhood protects four hours");
    const seeded = await fetch(server.baseUrl + "/admin/video/play/51", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ ratingKey:"202" }),
    });
    assert.equal(seeded.status,200);
    let active = await (await fetch(server.baseUrl + "/admin/video/queue")).json();
    assert.equal(active.autoProgram,true);
    assert.equal(active.clips[active.index].ratingKey,"202", "selected video is the first adaptive seed");
    assert.equal(new Set(active.clips.map(c=>c.ratingKey)).size,active.clips.length,"no duplicate planned videos");
    await fetch(server.baseUrl + "/admin/video/next", { method:"POST" });
    active = await (await fetch(server.baseUrl + "/admin/video/queue")).json();
    assert.equal(active.clips[active.index].ratingKey,"201","next suitable video is selected at the boundary");
    const add = await fetch(server.baseUrl + "/admin/video/queue", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ action:"next", revision:active.revision, playlistKey:"52", ratingKey:"202" }),
    });
    assert.equal(add.status,200);
    await fetch(server.baseUrl + "/admin/video/next", { method:"POST" });
    active = await (await fetch(server.baseUrl + "/admin/video/queue")).json();
    assert.equal(active.clips[active.index].ratingKey,"202");
    assert.equal(active.clips[active.index].manual,true);
    assert.equal(active.autoProgram,true,"manual next wins without disabling adaptive continuation");
  } finally {
    await server.stop();
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});

test("TV plans four upcoming clips, exposes them to the shared overlay, and prioritizes manual next", async () => {
  const { srv } = makeStub('<Playlist ratingKey="51" title="90s Hits" playlistType="video"/>', 9);
  await new Promise(r => srv.listen(0,"127.0.0.1",r));
  const base = "http://127.0.0.1:" + srv.address().port;
  const server = await startServer({ PUBLIC_DIR: makePublicDir({withAssets:true}), PLEX_BASE:base,
    PLEXAMP_BASE:base, PLEXAMP_CLIENT_IDENTIFIER:"video-queue-test", POLL_MS:"200" });
  const post=(path,body={})=>fetch(server.baseUrl+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const get=async()=> (await fetch(server.baseUrl+"/admin/video/queue")).json();
  const filled=async()=>{
    for(let i=0;i<30;i++){const q=await get();if(q.clips.length-q.index-1>=4)return q;await delay(100);}
    assert.fail("TV queue did not fill");
  };
  try {
    assert.equal((await post("/admin/video/play/51",{ratingKey:"201",autoProgram:true})).status,200);
    let q=await filled();
    assert.equal(q.clips[q.index].ratingKey,"201");
    const next=q.clips.slice(q.index+1,q.index+5);
    assert.equal(new Set([q.clips[q.index].ratingKey,...next.map(c=>c.ratingKey)]).size,5);
    const overlay=await (await fetch(server.baseUrl+"/api/up-next")).json();
    assert.equal(overlay.available,true);
    assert.deepEqual(overlay.tracks.map(c=>c.ratingKey),next.map(c=>c.ratingKey));
    assert.ok(overlay.tracks.every(c=>c.source==="dj"&&c.artist.startsWith("Artist")&&c.artUrl===""));
    const manualKey=String([202,203,204,205,206,207,208,209].find(k=>!next.some(c=>c.ratingKey===String(k))));
    assert.equal((await post("/admin/video/queue",{action:"next",revision:q.revision,playlistKey:"51",ratingKey:manualKey})).status,200);
    q=await filled();
    assert.equal(q.clips[q.index+1].ratingKey,manualKey);
    assert.equal(q.clips[q.index+1].manual,true);
    const manualOverlay=await (await fetch(server.baseUrl+"/api/up-next")).json();
    assert.equal(manualOverlay.tracks[0].ratingKey,manualKey);
    assert.equal(manualOverlay.tracks[0].source,"manual");
    assert.equal((await post("/admin/video/next")).status,200);
    q=await filled();
    assert.equal(q.clips[q.index].ratingKey,manualKey);
    assert.equal(new Set(q.clips.slice(q.index,q.index+5).map(c=>c.ratingKey)).size,5);
  } finally { await server.stop(); srv.closeAllConnections(); await new Promise(r=>srv.close(r)); }
});

test("TV startup and Up Next avoid today's recorded videos; manual selection still works", async () => {
  const fs=require("node:fs"), os=require("node:os"), path=require("node:path");
  const {srv}=makeStub('<Playlist ratingKey="51" title="2000s Hits" playlistType="video"/>',8);
  await new Promise(r=>srv.listen(0,"127.0.0.1",r));
  const base="http://127.0.0.1:"+srv.address().port;
  const data=path.join(fs.mkdtempSync(path.join(os.tmpdir(),"rsvp-tv-repeat-")),"video-skip-data.json");
  fs.writeFileSync(data,JSON.stringify(Object.fromEntries(["201","202","203"].map(key=>[
    key,{ratingKey:key,strikes:0,plays:1,history:[{type:"redemption",ts:Date.now()}]}
  ]))));
  const server=await startServer({PUBLIC_DIR:makePublicDir({withAssets:true}),PLEX_BASE:base,PLEXAMP_BASE:base,
    PLEXAMP_CLIENT_IDENTIFIER:"tv-repeat-test",POLL_MS:"200",VIDEO_SKIP_DATA_PATH:data});
  const post=(p,body={})=>fetch(server.baseUrl+p,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const get=async()=> (await fetch(server.baseUrl+"/admin/video/queue")).json();
  try {
    assert.equal((await post("/admin/video/dj")).status,200);
    let q;
    for(let i=0;i<40;i++){q=await get();if(q.clips.length-q.index>=5)break;await delay(100);}
    assert.equal(q.clips.length-q.index,5);
    assert.ok(q.clips.slice(q.index).every(c=>!["201","202","203"].includes(c.ratingKey)));
    assert.equal((await post("/admin/video/play/51",{ratingKey:"201",autoProgram:true})).status,200);
    q=await get();
    assert.equal(q.clips[q.index].ratingKey,"201","manual choice is not rejected");
  } finally {await server.stop();await new Promise(r=>srv.close(r));}
});

test("clock resync removes stale automatic lookahead without interrupting current or manual next", async () => {
  const {daypartForDate}=require("../../intelligence/video-programming");
  const fs=require("node:fs"), os=require("node:os"), path=require("node:path");
  const block=daypartForDate();
  const core=Object.keys(block.weights)[0], off=block.weights["90s Hits"]?"Street Rap":"90s Hits";
  const {srv}=makeStub('<Playlist ratingKey="51" title="'+off+'" playlistType="video"/><Playlist ratingKey="52" title="'+core.replace(/&/g,"&amp;")+'" playlistType="video"/>',9,true);
  await new Promise(r=>srv.listen(0,"127.0.0.1",r));
  const base="http://127.0.0.1:"+srv.address().port;
  const runtime=path.join(fs.mkdtempSync(path.join(os.tmpdir(),"rsvp-tv-clock-")),"runtime.json");
  const clip=(ratingKey,manual=false)=>({ratingKey:String(ratingKey),title:"Old "+ratingKey,playlistKey:"51",playlistTitle:off,manual});
  fs.writeFileSync(runtime,JSON.stringify({roomOwner:"tv",videoMode:{active:true,playlistKey:"51",playlistTitle:off,index:0,
    clips:[clip(5101),clip(5102),clip(5103,true),clip(5104),clip(5105)],mode:"lounge",startedAt:Date.now(),autoProgram:true,adaptive:true,repeat:"all"}}));
  const server=await startServer({PUBLIC_DIR:makePublicDir({withAssets:true}),PLEX_BASE:base,PLEXAMP_BASE:base,
    PLEXAMP_CLIENT_IDENTIFIER:"tv-clock-test",POLL_MS:"200",RUNTIME_STATE_PATH:runtime});
  const get=async()=> (await fetch(server.baseUrl+"/admin/video/queue")).json();
  try {
    let q;
    for(let i=0;i<50;i++){q=await get();if(q.clips.length-q.index===5 && q.clips[q.index+1].manual)break;await delay(100);}
    assert.equal(q.clips[q.index].ratingKey,"5101","current video remains");
    assert.equal(q.clips[q.index+1].ratingKey,"5103","manual next preserved");
    assert.ok(q.clips.slice(q.index+2).length===3 && q.clips.slice(q.index+2).every(c=>c.playlistKey==="52"),"stale automatic picks replaced with new block");
    await fetch(server.baseUrl+"/admin/video/next",{method:"POST"});
    q=await get();
    assert.equal(q.clips[q.index].ratingKey,"5103");
    await fetch(server.baseUrl+"/admin/video/next",{method:"POST"});
    q=await get();
    assert.equal(q.clips[q.index].playlistKey,"52");
  } finally {await server.stop();srv.closeAllConnections();await new Promise(r=>srv.close(r));}
});
