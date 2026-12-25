"use strict";

const fs = require("fs");
const path = require("path");
const { writeJsonAtomic } = require("./atomic-json");
const { normalizeLaneEvidence } = require("./lane-steering");
const { normalizeRadioRecent } = require("./track-dj");
const { normalizeManagedQueue } = require("./plex-queue");

const DEFAULT_PATH = process.env.RUNTIME_STATE_PATH || path.join(__dirname, "..", "data", "runtime-state.json");
const MODES = new Set(["lofi", "lounge", "rap", "rnb"]);
const { hasScene } = require("./lighting-scenes");

const DEFAULT_STATE = Object.freeze({
  version: 7,
  plexampPausedByRsvp: false,
  wasVideoMode: false,
  lightsEnabled: true,
  lightsScene: "",
  externalHueHold: false,
  seedMode: null,
  manualMode: null,
  manualLights: null,
  automation: { enabled: true, manualStop: false, stoppedMode: null, stoppedAt: 0 },
  roomOwner: "radio",
  videoMode: null,
  radioReturn: null,
  resumeFallbackIssued: false,
  videoResumeIndex: {},
  steeringEvidence: {},
  radioRecent: [],
  radioQueue: null,
});

function normalizeMode(value) {
  const mode = String(value || "").toLowerCase();
  if (mode === "wrap") return "lounge"; // one-release migration from the old label
  return MODES.has(mode) ? mode : "";
}

function normalize(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const vm = src.videoMode && typeof src.videoMode === "object"
    ? {
        active: !!src.videoMode.active,
        playlistKey: String(src.videoMode.playlistKey || ""),
        playlistTitle: String(src.videoMode.playlistTitle || ""),
        clips: Array.isArray(src.videoMode.clips)
          ? src.videoMode.clips
              .filter((c) => c && /^\d+$/.test(String(c.ratingKey || "")))
              .map((c) => ({ ratingKey: String(c.ratingKey), title: String(c.title || ""),
                ...(c.manual ? { manual: true } : {}),
                ...(c.fileName ? { fileName: String(c.fileName).slice(0, 512) } : {}),
                ...(/^\d+$/.test(String(c.playlistKey || "")) ? { playlistKey: String(c.playlistKey), playlistTitle: String(c.playlistTitle || "") } : {}),
              }))
          : [],
        index: Number.isInteger(src.videoMode.index) ? Math.max(0, src.videoMode.index) : 0,
        mode: normalizeMode(src.videoMode.mode),
        startedAt: Number.isFinite(Number(src.videoMode.startedAt)) ? Number(src.videoMode.startedAt) : 0,
        paused: !!src.videoMode.paused,
        positionMs: Math.max(0, Number(src.videoMode.positionMs) || 0),
        durationMs: Math.max(0, Number(src.videoMode.durationMs) || 0),
        repeat: ["all", "one", "off"].includes(src.videoMode.repeat) ? src.videoMode.repeat : "all",
        shuffle: !!src.videoMode.shuffle,
        adaptive: src.videoMode.adaptive !== false,
        autoProgram: !!src.videoMode.autoProgram,
        manualTitle: String(src.videoMode.manualTitle || "").slice(0, 200),
        manualUntil: Number.isFinite(Number(src.videoMode.manualUntil))
          ? Math.max(0, Number(src.videoMode.manualUntil))
          : 0,
      }
    : null;

  // Keep a half-completed TV -> Radio handoff across service restarts.
  const rr = src.radioReturn;
  const radioReturn = rr && !vm?.active && /^\d+$/.test(String(rr.id || ""))
    ? { id: String(rr.id), kioskConfirmed: !!rr.kioskConfirmed, fallbackIssued: !!rr.fallbackIssued, error: String(rr.error || "").slice(0, 128) }
    : null;

  const resume = {};
  if (src.videoResumeIndex && typeof src.videoResumeIndex === "object") {
    for (const [key, value] of Object.entries(src.videoResumeIndex)) {
      if (/^\d+$/.test(String(key)) && Number.isInteger(value) && value >= 0) resume[String(key)] = value;
    }
  }

  const seedModeValue = normalizeMode(src.seedMode?.mode);
  const seedMode = src.seedMode && typeof src.seedMode === "object" && seedModeValue
    && Number.isFinite(Number(src.seedMode.expiresAt)) && Number(src.seedMode.expiresAt) > 0
    ? { mode: seedModeValue, expiresAt: Number(src.seedMode.expiresAt) }
    : null;

  const manualModeValue = normalizeMode(src.manualMode?.mode);
  const mm = src.manualMode && typeof src.manualMode === "object" && manualModeValue
    && Number.isFinite(Number(src.manualMode.expiresAt)) && Number(src.manualMode.expiresAt) > 0
    ? { mode: manualModeValue, expiresAt: Number(src.manualMode.expiresAt) }
    : null;

  // Existing legacy manual Hue modes migrate to persistent overrides.
  // New club scenes never expire at a music handoff.
  const lightMode = String(src.manualLights?.mode || "").toLowerCase();
  const manualLightsValue = hasScene(lightMode) ? lightMode : normalizeMode(lightMode);
  const ml = manualLightsValue ? {
    mode: manualLightsValue,
    startedAt: Number.isFinite(Number(src.manualLights?.startedAt)) && Number(src.manualLights.startedAt) > 0
      ? Number(src.manualLights.startedAt) : 0,
  } : null;

  const a = src.automation && typeof src.automation === "object" ? src.automation : {};
  const manualStop = !!a.manualStop;
  const automation = manualStop
    ? {
        enabled: false,
        manualStop: true,
        stoppedMode: normalizeMode(a.stoppedMode) || null,
        stoppedAt: Number.isFinite(Number(a.stoppedAt)) ? Math.max(0, Number(a.stoppedAt)) : 0,
      }
    : { enabled: true, manualStop: false, stoppedMode: null, stoppedAt: 0 };

  return {
    version: 7,
    plexampPausedByRsvp: !!src.plexampPausedByRsvp,
    wasVideoMode: !!src.wasVideoMode || !!vm?.active,
    roomOwner: radioReturn ? "radio" : vm?.active || src.roomOwner === "tv" ? "tv" : "radio",
    lightsEnabled: src.lightsEnabled !== false,
    lightsScene: (() => { const v = String(src.lightsScene || "").toLowerCase(); return hasScene(v) || /^ambient-(day|night)$/.test(v) ? v : normalizeMode(v); })(),
    externalHueHold: !!src.externalHueHold,
    seedMode,
    manualMode: mm,
    manualLights: ml,
    automation,
    videoMode: vm && vm.playlistKey && vm.clips.length ? vm : null,
    radioReturn,
    resumeFallbackIssued: !!src.plexampPausedByRsvp && !!src.resumeFallbackIssued,
    videoResumeIndex: resume,
    steeringEvidence: normalizeLaneEvidence(src.steeringEvidence),
    radioRecent: normalizeRadioRecent(src.radioRecent),
    radioQueue: normalizeManagedQueue(src.radioQueue),
  };
}

function createStore(dataPath = DEFAULT_PATH) {
  function load() {
    try {
      if (!fs.existsSync(dataPath)) return normalize(DEFAULT_STATE);
      return normalize(JSON.parse(fs.readFileSync(dataPath, "utf8")));
    } catch (err) {
      console.warn(`[runtime-state] load failed: ${err.message}`);
      return normalize(DEFAULT_STATE);
    }
  }

  function save(state) {
    const next = normalize(state);
    try {
      writeJsonAtomic(dataPath, next);
      return true;
    } catch (err) {
      console.warn(`[runtime-state] save failed: ${err.message}`);
      return false;
    }
  }

  return { load, save, path: dataPath };
}

const defaultStore = createStore();
module.exports = { ...defaultStore, createStore, normalize };