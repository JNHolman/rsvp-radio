"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function kiosk() {
  const source = fs.readFileSync("public/app/background.js", "utf8");
  const start = source.indexOf("const _musicVideo");
  assert.ok(start > 0);
  const callbacks = new Map();
  const video = {
    src: "", readyState: 1, currentTime: 0, duration: 180, classList: { add() {}, remove() {} },
    plays: 0, pauses: 0,
    play() { this.plays++; return Promise.resolve(); },
    pause() { this.pauses++; },
    load() {},
    removeAttribute(name) { if (name === "src") this.src = ""; },
    addEventListener(event, listener) { const list = callbacks.get(event) || []; list.push(listener); callbacks.set(event, list); },
    emit(event) { const list = callbacks.get(event) || []; callbacks.delete(event); for (const listener of list) listener(); },
  };
  const classList = { add() {}, remove() {}, toggle() {} };
  const context = vm.createContext({
    document: { getElementById: id => id === "musicVideo" ? video : { classList } },
    _stage: { classList }, _front: { classList }, _back: { classList },
    _finishHorizonReveal() {}, swapBackgroundIfNeeded() {},
    navigator: { sendBeacon() { return true; } },
    fetch: async () => ({ ok: true }), Blob, console,
    setTimeout() { return 1; }, clearTimeout() {},
  });
  vm.runInContext(source.slice(start), context);
  return { video, context };
}

test("a new playback occurrence reloads the same media and starts again", async () => {
  const { video, context: c } = kiosk();
  await c.enterMusicVideoMode("/media/200", "playing", "1000");
  video.emit("loadedmetadata");
  assert.equal(video.plays, 1);
  video.emit("ended");
  assert.equal(c.isMusicVideoEnded(), true);
  await c.enterMusicVideoMode("/media/200", "playing", "1001");
  video.emit("loadedmetadata");
  assert.equal(video.plays, 2);
  assert.equal(c.isMusicVideoEnded(), false);
});

test("an explicit resume plays a paused clip once; steady polls and ended clips never restart it", async () => {
  const { video, context: c } = kiosk();
  await c.enterMusicVideoMode("/media/200", "paused", "1000");
  video.emit("loadedmetadata");
  assert.equal(video.plays, 0);
  c.syncMusicVideoState("/media/200", "1000", "playing");
  c.syncMusicVideoState("/media/200", "1000", "playing");
  assert.equal(video.plays, 1);
  c.syncMusicVideoState("/media/200", "1000", "paused");
  c.syncMusicVideoState("/media/200", "1000", "playing");
  assert.equal(video.plays, 2);
  video.emit("ended");
  c.syncMusicVideoState("/media/200", "1000", "paused");
  c.syncMusicVideoState("/media/200", "1000", "playing");
  assert.equal(video.plays, 2);
});
