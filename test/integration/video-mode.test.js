"use strict";
// Verifies the admin-triggered local video mode end-to-end against a stub that
// plays BOTH the Plex (:32400) and Plexamp (:32500) roles. PLEX_BASE and
// PLEXAMP_BASE both point at the stub; it routes by path.

const test   = require("node:test");
const assert = require("node:assert");
const http   = require("node:http");
const { startServer, makePublicDir } = require("../helpers/server-test-helper");
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function makeStub(extraPlaylists = "") {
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
    assert.equal(started.clips.length, 1);
    assert.equal(started.playlistKey, "51");
    const seeded = await fetch(server.baseUrl + "/admin/video/play/51", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ ratingKey:"202" }),
    });
    assert.equal(seeded.status,200);
    let active = await (await fetch(server.baseUrl + "/admin/video/queue")).json();
    assert.equal(active.autoProgram,true);
    assert.deepEqual(active.clips.map(c => c.ratingKey),["202"], "selected video is the first adaptive seed");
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
