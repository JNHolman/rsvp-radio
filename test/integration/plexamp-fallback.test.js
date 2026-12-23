"use strict";
// Verifies the now-playing card fallback: when /status/sessions is empty but
// the Plexamp :32500 timeline reports a playing track, the server builds the
// card from /library/metadata instead of going idle.

const test   = require("node:test");
const assert = require("node:assert");
const http   = require("node:http");
const { startServer, makePublicDir } = require("../helpers/server-test-helper");
function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

test("cached-playback fallback: empty sessions + playing timeline => card shows", async () => {
  const state = { timelinePlaying: true };
  const srv = http.createServer((req, res) => {
    const u = req.url || "";
    if (u.startsWith("/status/sessions")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="0"></MediaContainer>');
    }
    if (u.includes("/player/timeline/poll")) {
      const st = state.timelinePlaying ? "playing" : "stopped";
      res.writeHead(200, { "Content-Type": "text/xml" });
      return res.end(`<MediaContainer><Timeline type="music" state="${st}" ratingKey="100" time="5000" duration="200000"/></MediaContainer>`);
    }
    if (u.startsWith("/library/metadata/100")) {
      res.writeHead(200, { "Content-Type": "application/xml" });
      return res.end('<MediaContainer size="1"><Track ratingKey="100" title="Cached Song" grandparentTitle="The Artist" parentTitle="The Album" thumb="/library/x/thumb" duration="200000"/></MediaContainer>');
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const server = await startServer({
    PUBLIC_DIR:   makePublicDir({ withAssets: true }),
    PLEX_BASE:    base,
    PLEXAMP_BASE: base,
    POLL_MS:      "200",
    PLEXAMP_CLIENT_IDENTIFIER: "fb-test-client",
  });

  try {
    await delay(400);
    let st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(st.media.type, "audio", "card shows audio from timeline fallback");
    assert.equal(st.media.title, "Cached Song");
    assert.equal(st.media.artist, "The Artist");
    assert.equal(st.media.album, "The Album");
    assert.equal(st.plexampFallback, true);

    // When the timeline stops, we go back to idle (no false card)
    state.timelinePlaying = false;
    await delay(400);
    st = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(st.media.type, "idle", "truly stopped => idle, no phantom card");
  } finally {
    await server.stop();
    await new Promise((r) => srv.close(r));
  }
});
async function observed(base, check) {
  for (let i = 0; i < 60; i++) {
    const s = await (await fetch(base + "/state")).json();
    if (check(s)) return s;
    await delay(100);
  }
  assert.fail("receiver state did not converge");
}

async function receiverFixture() {
  const state = { key: "100", playerState: "playing", live: true, commands: 0 };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    const xml = body => { res.setHeader("Content-Type", "application/xml"); res.end(body); };
    if (u.pathname === "/status/sessions") return xml(state.live
      ? '<MediaContainer><Track ratingKey="' + state.key + '" title="Song ' + state.key + '" grandparentTitle="Artist" duration="200000" viewOffset="5000"><Player product="Plexamp" machineIdentifier="pi" state="' + state.playerState + '"/></Track></MediaContainer>'
      : '<MediaContainer size="0"/>');
    if (u.pathname === "/player/timeline/poll") return xml('<MediaContainer><Timeline type="music" state="' + state.playerState + '" ratingKey="' + state.key + '" time="5000" duration="200000"/></MediaContainer>');
    if (u.pathname.startsWith("/library/metadata/")) return xml('<MediaContainer><Track ratingKey="' + state.key + '" title="Song ' + state.key + '" grandparentTitle="Artist" duration="200000"/></MediaContainer>');
    if (u.pathname === "/player/playback/playMedia") state.commands++;
    return xml("<MediaContainer/>");
  });
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  return { state, srv, base: "http://127.0.0.1:" + srv.address().port };
}

test("cached receiver playback retains Radio skip observations across source changes", async () => {
  const { state, srv, base } = await receiverFixture();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }), PLEX_BASE: base, PLEXAMP_BASE: base,
    PLEXAMP_CLIENT_IDENTIFIER: "pi", POLL_MS: "150", RSVP_TRACK_DJ: "1",
  });
  try {
    await observed(server.baseUrl, s => s.media.ratingKey === "100");
    state.live = false;
    await observed(server.baseUrl, s => s.plexampFallback && s.media.ratingKey === "100");
    const skips = async () => (await (await fetch(server.baseUrl + "/admin/skip-data")).json()).tracks;
    assert.equal((await skips()).length, 0, "source transition is not a skip");
    state.playerState = "paused";
    await observed(server.baseUrl, s => s.appState === "AUDIO_PAUSED");
    assert.equal((await skips()).length, 0, "pause is not a skip");
    state.playerState = "playing";
    await observed(server.baseUrl, s => s.appState === "AUDIO_PLAYING");
    state.key = "101";
    await observed(server.baseUrl, s => s.media.ratingKey === "101");
    state.key = "102";
    const snapshot = await observed(server.baseUrl, s => s.media.ratingKey === "102");
    assert.equal(snapshot.trackDJ.skips, 2);
    assert.deepEqual((await skips()).map(t => [t.ratingKey, t.strikes]).sort(), [["100", 1], ["101", 1]]);
    state.playerState = "stopped";
    await observed(server.baseUrl, s => s.appState === "IDLE");
    assert.deepEqual((await skips()).map(t => [t.ratingKey, t.strikes]).sort(), [["100", 1], ["101", 1]], "stop is not a skip");
    assert.equal((await (await fetch(server.baseUrl+"/state")).json()).trackDJ.skips,0);
    assert.equal(state.commands, 0, "track DJ must not replace the caller's queue");
  } finally {
    await server.stop();
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});

test("cached playback participates in scheduled playlist alignment", async () => {
  const { state, srv, base } = await receiverFixture();
  state.live = false;
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }), PLEX_BASE: base, PLEXAMP_BASE: base,
    PLEXAMP_CLIENT_IDENTIFIER: "pi", POLL_MS: "150",
    PLAYLIST_LOFI: "71", PLAYLIST_LOUNGE: "72", PLAYLIST_RAP: "73", PLAYLIST_RNB: "74",
  });
  try {
    // Force the known current schedule through the existing manual sync endpoint,
    // then confirm that cached track data can actually issue playlist commands.
    await observed(server.baseUrl, s => s.plexampFallback && s.media.ratingKey === "100");
    await fetch(server.baseUrl + "/admin/force-timeblock-sync", { method: "POST" });
    await observed(server.baseUrl, s => !!s.music.lastCommandedPlaylist);
    assert.ok(state.commands > 0);
  } finally {
    await server.stop();
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});
