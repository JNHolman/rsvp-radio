"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startServer, makePublicDir } = require("../helpers/server-test-helper");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail("expected state was not observed within deadline");
}
function fakeReceiver() {
  const state = { playing: true, pause: 0, play: 0, skip: 0, allowPlay: true };
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    const xml = body => { res.writeHead(200, { "Content-Type": "application/xml" }); res.end(body); };
    if (url.startsWith("/status/sessions")) return xml("<MediaContainer/>");
    if (url.includes("/player/timeline/poll")) return xml(
      '<MediaContainer><Timeline type="music" state="' + (state.playing ? "playing" : "paused") + '" ratingKey="100"/></MediaContainer>'
    );
    if (url.includes("/player/playback/pause")) { state.pause++; state.playing = false; return xml("<ok/>"); }
    if (url.includes("/player/playback/play")) { state.play++; if (state.allowPlay) state.playing = true; return xml("<ok/>"); }
    if (url.includes("/player/playback/skipNext")) { state.skip++; return xml("<ok/>"); }
    if (url.startsWith("/playlists/41/items")) return xml('<MediaContainer><Video ratingKey="201" title="Clip One"/></MediaContainer>');
    if (url.startsWith("/playlists")) return xml('<MediaContainer><Playlist ratingKey="41" title="Rap Videos" playlistType="video"/></MediaContainer>');
    if (url.startsWith("/library/metadata/")) return xml('<MediaContainer><Track ratingKey="100" title="Song" grandparentTitle="Artist" duration="180000"/></MediaContainer>');
    res.writeHead(404); res.end();
  });
  return { server, state };
}
async function post(base, route, body) {
  const response = await fetch(base + route, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { response, body: await response.json() };
}
async function getState(base) {
  return (await fetch(base + "/state")).json();
}

test("remote return waits for a matching stopped-kiosk acknowledgement, survives restart, and confirms Radio", async () => {
  const { server: receiver, state } = fakeReceiver();
  await new Promise(resolve => receiver.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + receiver.address().port;
  const runtime = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rsvp-radio-return-")), "state.json");
  const env = {
    PUBLIC_DIR: makePublicDir({ withAssets: true }), PLEX_BASE: base, PLEXAMP_BASE: base,
    PLEXAMP_CLIENT_IDENTIFIER: "return-test-client", POLL_MS: "200", RUNTIME_STATE_PATH: runtime,
  };
  let rsvp;
  try {
    rsvp = await startServer(env);
    let r = await post(rsvp.baseUrl, "/admin/video/play/41");
    assert.equal(r.response.status, 200);
    await eventually(async () => (await getState(rsvp.baseUrl)).media.type === "video");
    assert.equal(state.playing, false);
    assert.equal(state.pause, 1);
    r = await post(rsvp.baseUrl, "/admin/video/radio");
    assert.equal(r.response.status, 202);
    const id = r.body.handoffId;
    let snapshot = await getState(rsvp.baseUrl);
    assert.equal(snapshot.media.type, "idle");
    assert.equal(snapshot.radioReturn.id, id);
    await delay(450);
    assert.equal(state.play, 0, "Radio cannot start before the kiosk stops video");
    const stale = await post(rsvp.baseUrl, "/api/radio-ready", { handoffId: "stale" });
    assert.equal(stale.body.ignored, true);
    assert.equal(state.play, 0);

    // Restart mid-handoff. The unacknowledged intent survives without
    // prematurely resuming the receiver.
    await rsvp.stop();
    rsvp = await startServer(env);
    snapshot = await getState(rsvp.baseUrl);
    assert.equal(snapshot.radioReturn.id, id);
    assert.equal(snapshot.radioReturn.kioskConfirmed, false);
    await delay(450);
    assert.equal(state.play, 0);
    const confirmed = await post(rsvp.baseUrl, "/api/radio-ready", { handoffId: id });
    assert.equal(confirmed.body.ok, true);
    await eventually(async () => {
      const current = await getState(rsvp.baseUrl);
      return current.radioReturn === null && current.plexamp.pausedByRsvpVideo === false;
    });
    assert.equal(state.playing, true);
    assert.equal(state.play, 1);
    assert.equal(state.skip, 0, "normal Radio return must not skip the paused song");
  } finally {
    if (rsvp) await rsvp.stop();
    await new Promise(resolve => receiver.close(resolve));
    fs.rmSync(path.dirname(runtime), { recursive: true, force: true });
  }
});

test("an HTTP 200 without confirmed playback remains pending; skip fallback is at most once", async () => {
  const { server: receiver, state } = fakeReceiver();
  state.allowPlay = false;
  await new Promise(resolve => receiver.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + receiver.address().port;
  let rsvp;
  try {
    rsvp = await startServer({ PUBLIC_DIR: makePublicDir({ withAssets: true }), PLEX_BASE: base,
      PLEXAMP_BASE: base, PLEXAMP_CLIENT_IDENTIFIER: "return-unconfirmed-client", POLL_MS: "200" });
    assert.equal((await post(rsvp.baseUrl, "/admin/video/play/41")).response.status, 200);
    const { body } = await post(rsvp.baseUrl, "/admin/video/radio");
    await post(rsvp.baseUrl, "/api/radio-ready", { handoffId: body.handoffId });
    await eventually(async () => (await getState(rsvp.baseUrl)).radioReturn?.error === "plexamp_playback_unconfirmed", 12000);
    assert.equal(state.playing, false);
    assert.equal(state.skip, 1);
    assert.equal((await getState(rsvp.baseUrl)).plexamp.pausedByRsvpVideo, true);
    await delay(3500);
    assert.equal(state.skip, 1, "retries cannot keep skipping tracks");
    state.allowPlay = true;
    await eventually(async () => (await getState(rsvp.baseUrl)).radioReturn === null, 12000);
    assert.equal(state.playing, true);
    assert.equal(state.skip, 1);
  } finally {
    if (rsvp) await rsvp.stop();
    await new Promise(resolve => receiver.close(resolve));
  }
});

test("last failed video waits for kiosk release before Radio recovers", async () => {
  const {server:receiver,state} = fakeReceiver();
  await new Promise(resolve => receiver.listen(0,"127.0.0.1",resolve));
  const base = "http://127.0.0.1:" + receiver.address().port;
  let rsvp;
  try {
    rsvp = await startServer({ PUBLIC_DIR:makePublicDir({withAssets:true}), PLEX_BASE:base, PLEXAMP_BASE:base,
      PLEXAMP_CLIENT_IDENTIFIER:"pi", POLL_MS:"200" });
    await post(rsvp.baseUrl,"/admin/video/play/41");
    const media = await eventually(async () => {
      const value = (await getState(rsvp.baseUrl)).media;
      return value.playbackId && value;
    });
    const result = await post(rsvp.baseUrl,"/video-failed",media);
    assert.equal(result.body.tvContinues,false);
    const pending = (await getState(rsvp.baseUrl)).radioReturn;
    assert.ok(pending?.id);
    assert.equal(state.play,0);
    await post(rsvp.baseUrl,"/api/radio-ready",{handoffId:pending.id});
    await eventually(async () => !(await getState(rsvp.baseUrl)).radioReturn);
    assert.equal(state.play,1);
    assert.equal((await post(rsvp.baseUrl,"/video-failed",media)).body.ignored,true);
    assert.equal(state.play,1);
  } finally {
    if (rsvp) await rsvp.stop();
    await new Promise(resolve => receiver.close(resolve));
  }
});

test("Stop cancels a pending Radio return even if the kiosk replies later", async () => {
  const {server:receiver,state} = fakeReceiver();
  await new Promise(resolve => receiver.listen(0,"127.0.0.1",resolve));
  const base = "http://127.0.0.1:" + receiver.address().port;
  let rsvp;
  try {
    rsvp = await startServer({ PUBLIC_DIR:makePublicDir({withAssets:true}), PLEX_BASE:base, PLEXAMP_BASE:base,
      PLEXAMP_CLIENT_IDENTIFIER:"pi", POLL_MS:"200" });
    await post(rsvp.baseUrl,"/admin/video/play/41");
    const {body} = await post(rsvp.baseUrl,"/admin/video/radio");
    assert.ok(body.handoffId);
    await post(rsvp.baseUrl,"/admin/video/stop");
    const stale = await post(rsvp.baseUrl,"/api/radio-ready",{handoffId:body.handoffId});
    assert.equal(stale.body.ignored,true);
    const snapshot = await getState(rsvp.baseUrl);
    assert.equal(snapshot.radioReturn,null);
    assert.equal(snapshot.plexamp.pausedByRsvpVideo,false);
    assert.equal(state.play,0);
  } finally {
    if (rsvp) await rsvp.stop();
    await new Promise(resolve => receiver.close(resolve));
  }
});

test("Stop leaves a usable Radio return without waking Plexamp until kiosk acknowledgement", async () => {
  const {server:receiver,state} = fakeReceiver();
  await new Promise(resolve => receiver.listen(0,"127.0.0.1",resolve));
  const base = "http://127.0.0.1:" + receiver.address().port;
  let rsvp;
  try {
    rsvp = await startServer({ PUBLIC_DIR:makePublicDir({withAssets:true}), PLEX_BASE:base, PLEXAMP_BASE:base,
      PLEXAMP_CLIENT_IDENTIFIER:"pi", POLL_MS:"200" });
    assert.equal((await post(rsvp.baseUrl,"/admin/video/play/41")).response.status,200);
    assert.equal((await post(rsvp.baseUrl,"/admin/video/stop")).response.status,200);
    await eventually(async () => {
      const snapshot = await getState(rsvp.baseUrl);
      return snapshot.owner === "tv" && snapshot.appState === "IDLE";
    });
    assert.equal(state.play,0);
    const returned = await post(rsvp.baseUrl,"/admin/video/radio");
    assert.equal(returned.response.status,202);
    await delay(300);
    assert.equal(state.play,0);
    await post(rsvp.baseUrl,"/api/radio-ready",{handoffId:returned.body.handoffId});
    await eventually(async () => (await getState(rsvp.baseUrl)).radioReturn === null);
    assert.equal(state.play,1);
  } finally {
    if (rsvp) await rsvp.stop();
    receiver.closeAllConnections();
    await new Promise(resolve => receiver.close(resolve));
  }
});
