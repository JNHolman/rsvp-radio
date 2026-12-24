const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore, normalize } = require("../../intelligence/runtime-state");

test("runtime state round-trips TV, manual control and Hue intent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsvp-runtime-state-"));
  const store = createStore(path.join(dir, "runtime.json"));
  assert.equal(store.save({
    plexampPausedByRsvp: true,
    wasVideoMode: true,
    lightsEnabled: false,
    lightsScene: "rnb",
    manualMode: { mode: "rnb", expiresAt: Date.now() + 60000 },
    manualLights: { mode: "lounge", expiresAt: Date.now() + 45000 },
    automation: { enabled: false, manualStop: true, stoppedMode: "rap", stoppedAt: 99 },
    videoMode: {
      active: true,
      playlistKey: "123",
      playlistTitle: "Rap Videos",
      clips: [{ ratingKey: "10", title: "A" }, { ratingKey: "11", title: "B" }],
      index: 1,
      mode: "rap",
      startedAt: 99,
      paused: true,
      manualUntil: Date.now() + 30000,
    },
    videoResumeIndex: { "123": 1, "456": 3 },
  }), true);

  const loaded = store.load();
  assert.equal(loaded.plexampPausedByRsvp, true);
  assert.equal(loaded.lightsEnabled, false);
  assert.equal(loaded.lightsScene, "rnb");
  assert.equal(loaded.manualMode.mode, "rnb");
  assert.equal(loaded.manualLights.mode, "lounge");
  assert.equal(loaded.automation.manualStop, true);
  assert.equal(loaded.automation.enabled, false);
  assert.equal(loaded.videoMode.playlistKey, "123");
  assert.equal(loaded.videoMode.index, 1);
  assert.equal(loaded.videoMode.paused, true);
  assert.ok(loaded.videoMode.manualUntil > Date.now(), "manual TV expiry survives persistence");
  assert.deepEqual(loaded.videoResumeIndex, { "123": 1, "456": 3 });
});

test("runtime state drops malformed persisted control/video data safely", () => {
  const n = normalize({
    plexampPausedByRsvp: "yes",
    lightsEnabled: true,
    lightsScene: "not-a-mode",
    seedMode: { mode: "bad", expiresAt: "never" },
    manualMode: { mode: "bad", expiresAt: "never" },
    manualLights: { mode: "bad", expiresAt: "never" },
    automation: { enabled: true, manualStop: true, stoppedMode: "bad", stoppedAt: -10 },
    videoMode: { active: true, playlistKey: "not-numeric", clips: [{ ratingKey: "x" }] },
    videoResumeIndex: { nope: -1, "42": 2 },
  });
  assert.equal(n.lightsScene, "");
  assert.equal(n.manualMode, null);
  assert.equal(n.manualLights, null);
  assert.deepEqual(n.automation, { enabled: false, manualStop: true, stoppedMode: null, stoppedAt: 0 });
  assert.equal(n.videoMode, null);
  assert.deepEqual(n.videoResumeIndex, { "42": 2 });
});

test("runtime state migrates legacy wrap mode to lounge", () => {
  const expiresAt = Date.now() + 60000;
  const n = normalize({
    lightsScene: "wrap",
    seedMode: { mode: "wrap", expiresAt },
    manualMode: { mode: "wrap", expiresAt },
    manualLights: { mode: "wrap", expiresAt },
    automation: { manualStop: true, stoppedMode: "wrap", stoppedAt: 1 },
  });
  assert.equal(n.version, 7);
  assert.equal(n.lightsScene, "lounge");
  assert.equal(n.seedMode.mode, "lounge");
  assert.equal(n.manualMode.mode, "lounge");
  assert.equal(n.manualLights.mode, "lounge");
  assert.equal(n.automation.stoppedMode, "lounge");
});

test("club scene and its starting time survive restart independently of music", () => {
  const startedAt = Date.now() - 12345;
  const n = normalize({
    lightsScene: "the-tunnel",
    manualLights: { mode: "the-tunnel", startedAt },
    manualMode: { mode: "rap", expiresAt: Date.now() + 10000 },
    externalHueHold: true,
  });
  assert.equal(n.manualLights.mode, "the-tunnel");
  assert.equal(n.manualLights.startedAt, startedAt);
  assert.equal(n.lightsScene, "the-tunnel");
  assert.equal(n.manualMode.mode, "rap");
  assert.equal(n.externalHueHold, true);
  assert.deepEqual(normalize({ manualLights: { mode: "lounge", expiresAt: 1 } }).manualLights,
    { mode: "lounge", startedAt: 0 });
});


test("pending acknowledged or unacknowledged Radio return survives a restart without creating TV ownership", () => {
  const value = normalize({ plexampPausedByRsvp: true, radioReturn: {
    id: "123456", kioskConfirmed: true, fallbackIssued: true, error: "plexamp_playback_unconfirmed",
  } });
  assert.equal(value.videoMode, null);
  assert.deepEqual(value.radioReturn, { id: "123456", kioskConfirmed: true, fallbackIssued: true, error: "plexamp_playback_unconfirmed" });
  assert.equal(normalize({ radioReturn: { id: "bad" } }).radioReturn, null);
});

test("steering evidence survives runtime reload without restoring session-only flags", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsvp-lane-evidence-"));
  try {
    const store = createStore(path.join(dir, "runtime.json"));
    assert.equal(store.save({ steeringEvidence: { "42": {
      plays: 5, skips: 3, successfulRuns: 2, failedThisSession: true, cleanStreak: 2,
    } } }), true);
    assert.deepEqual(createStore(store.path).load().steeringEvidence, {
      "42": { plays: 5, skips: 3, successfulRuns: 2 },
    });
    assert.deepEqual(normalize({}).steeringEvidence, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("stopped TV retains its queue without restarting it, including during a Radio handoff", () => {
  const videoMode = { active: false, playlistKey: "41", clips: [{ ratingKey: "201", title: "Clip", manual: true }],
    index: 0, positionMs: 12000, durationMs: 60000, repeat: "one", shuffle: true, adaptive: false };
  const stopped = normalize({ roomOwner: "tv", videoMode });
  assert.equal(stopped.roomOwner, "tv");
  assert.equal(stopped.videoMode.active, false);
  assert.equal(stopped.videoMode.positionMs, 12000);
  assert.equal(stopped.videoMode.clips[0].manual, true);
  const returning = normalize({ roomOwner: "radio", videoMode, radioReturn: { id: "12345" } });
  assert.equal(returning.roomOwner, "radio");
  assert.equal(returning.radioReturn.id, "12345");
  assert.equal(returning.videoMode.active, false);
});

test("recent Radio recordings persist across restart, deduplicate, and remain bounded", t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rsvp-radio-recent-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=createStore(path.join(dir,"state.json"));
  const recent=Array.from({length:53},(_,i)=>String(i+1));
  assert.ok(store.save({radioRecent:[...recent,"bad","4"]}));
  const saved=createStore(store.path).load().radioRecent;
  assert.equal(saved.length,50);
  assert.equal(saved.at(-1),"4");
  assert.equal(saved.includes("bad"),false);
  assert.equal(saved.filter(k=>k==="4").length,1);
});

test("Radio queue ownership and exact inserted item identifiers survive a restart", t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rsvp-radio-queue-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=createStore(path.join(dir,"state.json"));
  assert.ok(store.save({radioQueue:{id:"7",auto:[{id:"81",key:"50",lane:"game night"},{id:"bad",key:"5"}],refreshPending:true}}));
  assert.deepEqual(createStore(store.path).load().radioQueue,{id:"7",auto:[{id:"81",key:"50",lane:"game night"}],refreshPending:true});
});
