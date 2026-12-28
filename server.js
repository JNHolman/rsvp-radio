"use strict";

/**
 * server.js — RSVP Radio / TV orchestration server
 *
 * Owns system state, Plex/Plexamp coordination, Radio/TV ownership, scheduled
 * programming, weighted handoffs, Hue intent, reputation and the kiosk/admin
 * API. The browser renders state and sends controls; it does not run a second
 * automation clock.
 */

// Auto-load .env before config so manual `node server.js` and `npm start`
// use the same values as the systemd deployment. EnvironmentFile= already
// covers production, while dotenv keeps local/manual starts predictable.
//
// If dotenv is unavailable, real environment variables still work.



try {
  require("dotenv").config();
} catch (err) {
  console.warn("[server] dotenv unavailable:", err.message, "— relying on real env vars");
}

const express  = require("express");
const { exec } = require("child_process");
const { URL }  = require("url");
const fs       = require("fs");
const path     = require("path");
const cfg         = require("./config");
const skipTracker = require("./intelligence/skip-tracker");
const videoSkipTracker = skipTracker.createTracker(process.env.VIDEO_SKIP_DATA_PATH || path.join(__dirname, "data", "video-skip-data.json"));
const plexSync    = require("./intelligence/plex-sync");
const session     = require("./intelligence/session");
const playlistCtl = require("./intelligence/playlist-controller");
const blendPolicy = require("./intelligence/blend-policy");

const videoRecovery = require("./intelligence/video-recovery");
const videoEvent = require("./intelligence/video-event");
const videoProgramming = require("./intelligence/video-programming");
const videoMedia = require("./intelligence/video-media");
const automationPolicy = require("./intelligence/automation-policy");
const laneSteering = require("./intelligence/lane-steering");
const plexParser  = require("./intelligence/plex-parser");
const plexArt     = require("./intelligence/plex-art");
const requestAuth = require("./intelligence/request-auth");
const runtimeState = require("./intelligence/runtime-state");
const timeblocks  = require("./shared/timeblocks");
const solarPhase = require("./shared/solar-phase");
const { createSolarClock } = require("./shared/solar-clock");
const ambientLight = require("./intelligence/ambient-light");
const clubLights = require("./intelligence/lighting-scenes");
const lightingCadence = require("./intelligence/lighting-cadence");
const plexQueue = require("./intelligence/plex-queue");
const _persistedRuntime = runtimeState.load();

// ── Express setup ─────────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: "64kb" }));

// LAN controls intentionally require no login, but a random internet page open
// on a phone/laptop must not be able to submit cross-site mutations to the Pi.
// Non-browser clients (curl/Plex) do not send Sec-Fetch-Site and remain valid.
app.use((req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (!requestAuth.browserMutationAllowed({
    secFetchSite: req.get("sec-fetch-site"),
    origin: req.get("origin"),
    host: req.get("host"),
  })) {
    return res.status(403).json({ ok: false, error: "cross_site_forbidden" });
  }
  return next();
});

const fetch = global.fetch.bind(global);
const PLEXAMP_BASE = process.env.PLEXAMP_BASE || "http://localhost:32500";
let PLEXAMP_PI_ID = process.env.PLEXAMP_CLIENT_IDENTIFIER || cfg.PLEX_TARGET_CLIENT_IDENTIFIER || "";
const PLEXAMP_DISCOVERY_INTERVAL_MS = 5 * 60 * 1000;
const PLEXAMP_RECOVERY_MIN_MS = 15 * 1000;
let _confirmedPlexampId = "", _plexampDiscoveryAt = 0, _plexampDiscoveryPending = null;
let _plexampRecoveryAt = 0, _plexampRetryMs = PLEXAMP_RECOVERY_MIN_MS;

// The local receiver is authoritative after re-registration; configured IDs are
// only a fallback until /resources is available. Never discover from PMS sessions.
async function refreshPlexampIdentity(recover = false) {
  if (_plexampDiscoveryPending) return _plexampDiscoveryPending;
  const now = Date.now();
  if (now < _plexampDiscoveryAt && (!recover || now < _plexampRecoveryAt)) return PLEXAMP_PI_ID;
  _plexampDiscoveryPending = (async () => {
    let found = "", changed = false;
    try {
      const r = await fetch(new URL("/resources", PLEXAMP_BASE), {
        headers: { Accept: "application/xml" }, signal: AbortSignal.timeout(1500), redirect: "error",
      });
      if (r.ok) {
        const id = plexParser.parseLocalPlexampIdentifier(await r.text());
        if (id) {
          found = id;
          changed = id !== PLEXAMP_PI_ID;
          if (changed) {
            PLEXAMP_PI_ID = id;
            _prevPollTrack = null;
            trackDJ?.setTarget(id);
            _upNextCache.key = ""; _upNextCache.result = null; _upNextCache.pending = null; _upNextCache.at = 0;
          }
          if (id !== _confirmedPlexampId) console.log(`[plexamp] Local player discovered: ${id}`);
          _confirmedPlexampId = id;
        }
      }
    } catch { /* preserve the last known receiver during a temporary outage */ }
    finally {
      const finished = Date.now();
      // Healthy discovery is infrequent. Failures and unchanged-ID recovery
      // attempts back off so an unrelated phone session or outage cannot hammer Plexamp.
      if (found && (changed || !recover)) {
        _plexampRetryMs = PLEXAMP_RECOVERY_MIN_MS;
        _plexampRecoveryAt = 0;
        _plexampDiscoveryAt = finished + PLEXAMP_DISCOVERY_INTERVAL_MS;
      } else {
        _plexampRecoveryAt = finished + _plexampRetryMs;
        _plexampDiscoveryAt = found ? finished + PLEXAMP_DISCOVERY_INTERVAL_MS : _plexampRecoveryAt;
        _plexampRetryMs = Math.min(_plexampRetryMs * 2, PLEXAMP_DISCOVERY_INTERVAL_MS);
      }
      _plexampDiscoveryPending = null;
    }
    return PLEXAMP_PI_ID;
  })();
  return _plexampDiscoveryPending;
}

// ── Audio feature state ───────────────────────────────────────────────────────
let lastFeatures = { bass: 0.0, energy: 0.0, updatedAt: 0 };

function clamp01(x) {
  const n = Number(x);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
}

function featuresNow() {
  const age = Date.now() - (lastFeatures.updatedAt || 0);
  if (!lastFeatures.updatedAt) return { bass: 0, energy: 0 };
  if (age <= cfg.FEATURES_STALE_MS) {
    return { bass: lastFeatures.bass, energy: lastFeatures.energy };
  }
  const t = Math.min(1, (age - cfg.FEATURES_STALE_MS) / cfg.FEATURES_DECAY_MS);
  return {
    bass:   +(lastFeatures.bass   * (1 - t)).toFixed(4),
    energy: +(lastFeatures.energy * (1 - t)).toFixed(4),
  };
}

function featureHealth() {
  if (!lastFeatures.updatedAt) return { fresh: false, updatedAt: 0, ageMs: null };
  const ageMs = Math.max(0, Date.now() - lastFeatures.updatedAt);
  return { fresh: ageMs <= cfg.FEATURES_STALE_MS, updatedAt: lastFeatures.updatedAt, ageMs };
}

// ── Time blocks ───────────────────────────────────────────────────────────────
function blockModeForNow() {
  return timeblocks.blockModeForDate(new Date());
}

// ── Fetch with timeout ────────────────────────────────────────────────────────
function fetchWithTimeout(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(t));
}

// Rediscover on receiver errors. Only retry a read when the identifier actually
// changed: replaying an ambiguous pause, skip or stop could change playback twice.
async function fetchPlexamp(url, ms) {
  const requestUrl = new URL(url);
  const target = requestUrl.searchParams.get("X-Plex-Target-Client-Identifier");
  let response, failure;
  try {
    response = await fetchWithTimeout(url, ms);
    if (response.ok) return response;
  } catch (error) { failure = error; }
  const id = await refreshPlexampIdentity(true);
  if (id && id !== target && requestUrl.pathname === "/player/timeline/poll") {
    requestUrl.searchParams.set("X-Plex-Target-Client-Identifier", id);
    return fetchWithTimeout(requestUrl.toString(), ms);
  }
  if (failure) throw failure;
  return response;
}

// ── Plex XML parsing ──────────────────────────────────────────────────────────
// Pure parsing lives in intelligence/plex-parser.js. These thin wrappers
// pass the configured client IDs through.

function parseSessions(xml) {
  const targetClientId = PLEXAMP_PI_ID;
  return plexParser.parseSessions(xml, {
    targetClientId,
    requireTargetTrack: process.env.RSVP_TRACK_DJ === "1",
    // TV is started explicitly from RSVP Admin. Plex remains the catalog,
    // but a stray Plex Web/TV session must never steal media ownership.
    ignoreVideo: true,
  });
}

function buildPlexArtUrl(thumb) {
  return plexArt.browserSafeSourceUrl(thumb, cfg.PLEX_BASE);
}



function publicAssetExists(assetPath) {
  const relative = String(assetPath || "").replace(/^\/+/, "");
  return require("fs").existsSync(require("path").join(cfg.PUBLIC_DIR, relative));
}

function assetHealth() {
  const required = [cfg.BG_DAY, cfg.BG_NIGHT];
  const missing = required.filter((asset) => !publicAssetExists(asset));
  return { ok: missing.length === 0, required, missing };
}

function requestAddress(req) {
  return String(req.socket?.remoteAddress || req.ip || "");
}

function localOnlyRequest(req) {
  return requestAuth.isLoopbackAddress(requestAddress(req));
}

// ── Video metadata helpers ────────────────────────────────────────────────────
// Parse artist/title from filename when Plex does not have proper metadata.
// Handles "Artist - Title (Clean).mp4" format.
function _parseFilenameMetadata(filePath) {
  if (!filePath) return null;
  const base = path.basename(filePath, path.extname(filePath));
  const dashIdx = base.indexOf(" - ");
  if (dashIdx === -1) return null;
  return {
    artist: base.slice(0, dashIdx).trim(),
    title:  base.slice(dashIdx + 3).trim(),
  };
}

// ── UI state ──────────────────────────────────────────────────────────────────
// Nested shape — server is the single source of truth. Browser renders only.
//
//   appState           — high-level state machine value
//   media.*            — current media identity and player state
//   mode.*             — current programming mode + source + manual expiry
//   video.*            — server-known video phase (none|playing|paused only)
//   intelligence.*     — strike count, Plex rating, last play percent
//   plexamp.*          — whether RSVP paused Plexamp for video handoff
//   music.*            — desired/commanded playlist + alignment
//   features.*         — bass/energy from analyzer (last reported)
//
// appState values:
//   IDLE | AUDIO_PLAYING | AUDIO_PAUSED | VIDEO_PLAYING | VIDEO_PAUSED
//
// mode.source values:
//   "manual" | "timeblock" | "video-session"
// First-song seed labels the session mode; it never selects Hue colors.
// Manual mode yields when the next scheduled 20-minute handoff begins.

function _emptyMedia() {
  return {
    type: "idle", playerState: "",
    title: "", artist: "", album: "",
    ratingKey: "", artUrl: "", mediaUrl: "",
    viewOffsetMs: 0, durationMs: 0,
  };
}

function _emptyMusic() {
  return {
    desiredPlaylist:        "",
    lastCommandedPlaylist:  "",
    commandAligned:         true,
  };
}

function _initialState() {
  return {
    appState: "IDLE",
    media:        _emptyMedia(),
    mode:         { current: blockModeForNow(), source: "timeblock", manualExpiresAt: 0 },
    video:        { phase: "none" },
    intelligence: { strikes: 0, softStrikes: 0, rating: 10, lastPlayPercent: null },
    plexamp:      { pausedByRsvpVideo: false },
    music:        _emptyMusic(),
    features:     { bass: 0, energy: 0 },
    updatedAt:    Date.now(),
    error:        "",
  };
}

function deriveAppState(playerState, isVideo) {
  if (!playerState || playerState === "stopped") return "IDLE";
  if (playerState === "paused")  return isVideo ? "VIDEO_PAUSED"  : "AUDIO_PAUSED";
  if (playerState === "playing") return isVideo ? "VIDEO_PLAYING" : "AUDIO_PLAYING";
  return "IDLE";
}

function _computeIntelligence(ratingKey, lastPlayPercent = null, tracker = skipTracker) {
  const base = { strikes: 0, softStrikes: 0, rating: 10, lastPlayPercent };
  if (!ratingKey) return base;
  const entry = tracker.getStatus(ratingKey);
  if (!entry) return base;
  return {
    strikes:         entry.strikes || 0,
    softStrikes:     entry.softStrikes || 0,
    rating:          plexSync.starsForStrikes(entry.strikes || 0, entry.softStrikes || 0),
    lastPlayPercent,
  };
}

let lastState = _initialState();

// ── Manual mode override (server-owned) ──────────────────────────────────────
// Set via POST /mode/:mode. Auto-expires when the next scheduled music blend
// begins. A manual selection made during an active blend survives that blend and
// expires at the following one. Cleared explicitly via POST /mode/clear.
let _manualMode = (_persistedRuntime.manualMode && _persistedRuntime.manualMode.expiresAt > Date.now())
  ? { ..._persistedRuntime.manualMode }
  : null; // { mode: "rap", expiresAt: 1234567890 } or null
let _automation = _persistedRuntime.automation?.manualStop
  ? { ..._persistedRuntime.automation }
  : { enabled: true, manualStop: false, stoppedMode: null, stoppedAt: 0 };
function _stopAutomation() {
  trackDJ?.suspend();
  _automation = { enabled:false, manualStop:true, stoppedMode:blockModeForNow(), stoppedAt:Date.now() };
  // Stop means stop NOW: clear decisions that were queued by automation so a
  // track/clip ending before the next poll cannot fire stale work.
  _pendingPlaylistSwitch = null;
  _musicBlendSession = null;
  _steering.cancelPending();
  _persistRuntimeState();
}
function _startAutomation() {
  _automation = { enabled:true, manualStop:false, stoppedMode:null, stoppedAt:0 };
  _persistRuntimeState();
}
function _maybeResumeAutomationForBlend(blendState = timeblocks.getMusicBlendState(new Date())) {
  if (!automationPolicy.shouldReclaimForBlend({
    manualStop: _automation.manualStop,
    stoppedAt: _automation.stoppedAt,
    blendState,
    blendHalfMin: timeblocks.MUSIC_BLEND_HALF_MIN,
  })) return false;

  _startAutomation();
  console.log(`[automation] future scheduled ${timeblocks.MUSIC_BLEND_WINDOW_MIN}-minute blend reclaimed automation control`);
  return true;
}

function _isManualActive() {
  if (!_manualMode) return false;
  if (Date.now() >= _manualMode.expiresAt) {
    console.log(`[mode] manual override expired (was ${_manualMode.mode})`);
    _manualMode = null;
    _persistRuntimeState();
    return false;
  }
  return true;
}

function _setManualMode(mode) {
  const expiresAt = timeblocks.getNextMusicBlendStartMs(new Date());
  _manualMode = { mode, expiresAt };
  // Explicit operator intent wins immediately over any queued automatic work.
  _pendingPlaylistSwitch = null;
  _musicBlendSession = null;
  _persistRuntimeState();
  console.log(`[mode] manual override → ${mode} (expires at next music blend ${new Date(expiresAt).toISOString()})`);
}

function _clearManualMode() {
  if (_manualMode) console.log(`[mode] manual override cleared (was ${_manualMode.mode})`);
  _manualMode = null;
  _persistRuntimeState();
}

// Hue scenes are independent of music and persist until LIGHTING > AUTO.
let _manualLights = _persistedRuntime.manualLights ? { ..._persistedRuntime.manualLights } : null;
function _isManualLightsActive() { return !!_manualLights; }
function _setManualLights(mode) {
  _manualLights = { mode, startedAt: Date.now() };
  _manualLightsSynced = false;
  _ambientLast = null;
  _lightsScene = mode;
  _persistRuntimeState();
}
function _clearManualLights() {
  _manualLights = null;
  _manualLightsSynced = false;
  _ambientLast = null;
  _persistRuntimeState();
}

// ── Pending playlist switch ──────────────────────────────────────────────────
// Boundary crosses queue a switch that fires at end of current track (option B).
// Manual mode changes fire IMMEDIATELY (user explicit intent).
let _pendingPlaylistSwitch = null; // { mode, playlistKey, queuedAt, reason, blendBoundaryMs? }
let _lastBlockMode = null;          // tracked across polls to detect boundary cross
let _musicBlendSession = null;      // active weighted handoff state for one boundary
let _lastCommandedPlaylist = "";    // last successfully commanded playlist ratingKey
let _firstStartAligned     = false; // whether first-start playlist alignment has been issued
let _suppressedVideoRatingKey = ""; // video ratingKey suppressed after browser playback failure

// Helper — does the server believe Plex is currently playing audio or video?
// Used to gate playlist commands so we never wake a stopped Plexamp.
// Plexamp is user-controlled; RSVP only steers an
// already-active session, never starts one from cold.
function _isPlayingNow() {
  if (_radioReturn) return false;
  const t = lastState.media?.type;
  const ps = lastState.media?.playerState;
  return (t === "audio" || t === "video") && (ps === "playing" || ps === "paused");
}

// ── Skip-driven playlist steering ─────────────────────────────────────────────
// Schedule boundaries select the mode anchor; repeated skips select an allowed
// adjacent lane within that mode. The playback coordinator executes switches.
const _laneMap = laneSteering.buildLaneMap(cfg);
const _lanePickFn = laneSteering.buildClaudePickFn({
  apiKey: cfg.ANTHROPIC_API_KEY,
  model: cfg.ANTHROPIC_MODEL,
  timeoutMs: cfg.ANTHROPIC_TIMEOUT_MS,
  fetchImpl: fetch,
});
const trackDJ = process.env.RSVP_TRACK_DJ === "1" ? require("./intelligence/plex-dj").createPlexDJ({
  base: cfg.PLEX_BASE,
  player: PLEXAMP_BASE,
  target: PLEXAMP_PI_ID,
  onReceiverFailure: () => refreshPlexampIdentity(true),
  token: cfg.PLEX_TOKEN,
  profiles: path.join(__dirname, "data", "neighborhoods.json"),
  getRecords: skipTracker.snapshot,
  recent: _persistedRuntime.radioRecent,
  onRecentChanged: recent => { _persistedRuntime.radioRecent = recent; _persistRuntimeState(); },
  managedQueue: _persistedRuntime.radioQueue,
  onQueueChanged: owned => {
    _persistedRuntime.radioQueue = owned;
    _persistRuntimeState();
    _upNextCache.key = ""; _upNextCache.result = null; _upNextCache.pending = null; _upNextCache.at = 0;
  },
  pick: _lanePickFn,
  skipThreshold: cfg.SKIP_STEER_THRESHOLD,
  skipWindowMs: cfg.STEERING_SKIP_WINDOW_MS || 10 * 60 * 1000,
}) : null;

function updateTrackDJ() {
  if (!trackDJ) return;
  const key = lastState.media?.ratingKey;
  const mode = _isManualActive() ? _manualMode.mode : blockModeForNow();
  const audible = () => _roomOwner === "radio" && !_videoMode.active &&
    !_videoTransitionInFlight && !_radioReturn && lastState.appState === "AUDIO_PLAYING" &&
    lastState.media.ratingKey === key;
  const allowed = () => _automation.enabled && audible() &&
    mode === (_isManualActive() ? _manualMode.mode : blockModeForNow());
  trackDJ.observe({ key, mode, manual: _isManualActive(), playing: Boolean(key) && audible(), allowed });
}

const _steering = laneSteering.createSteering({
  laneMap:       _laneMap,
  skipThreshold: cfg.SKIP_STEER_THRESHOLD,
  skipWindowMs:  cfg.STEERING_SKIP_WINDOW_MS || 10 * 60 * 1000,
  minDwellMs:    cfg.STEERING_MIN_DWELL_MS || 15 * 60 * 1000,
  pickFn:         _lanePickFn,
  initialEvidence: _persistedRuntime.steeringEvidence,
  onEvidenceChanged: () => _persistRuntimeState(),
  log: (m) => console.log(m),
});

// Queue a switch to an explicit lane ratingKey (not a mode). Fires at end of the
// current track via the same pending mechanism as boundary switches, so a steer
// never interrupts mid-song. Skipped when idle (never wake cold Plexamp).
function _canSteerMode(expectedMode) {
  const manual = _isManualActive();
  const mode = manual ? _manualMode.mode : blockModeForNow();
  return _roomOwner === "radio" && !_videoMode.active && _automation.enabled &&
    mode === expectedMode && (manual || !timeblocks.getMusicBlendState(new Date())) &&
    !_pendingPlaylistSwitch && _isPlayingNow();
}

function _queueLaneSwitch(lane, reason, expectedMode) {
  if (!lane || !lane.key) return;
  if (!_canSteerMode(expectedMode)) {
    console.log(`[steering] idle — not queueing lane "${lane.name}" (${reason})`);
    return;
  }
  _pendingPlaylistSwitch = {
    mode:        expectedMode,
    playlistKey: lane.key,
    queuedAt:    Date.now(),
    reason:      `steer→${lane.name} (${reason})`,
  };
  console.log(`[steering] queued lane switch → "${lane.name}" ${lane.key} (${reason}, fires at end of track)`);
}

function _fireImmediatePlaylistSwitch(mode, reason) {
  const playlistKey = playlistCtl.playlistKeyForMode(mode, cfg);
  if (!playlistKey) {
    console.log(`[playlist] would switch to ${mode} (${reason}) but PLAYLIST_${mode.toUpperCase()} not configured`);
    return;
  }
  // Idle = no command. Plexamp/Plex is user-controlled — RSVP never wakes it
  // up from cold. The desired mode is still recorded in /state.mode.current
  // (and music.desiredPlaylist) so that the moment the user starts playing,
  // the next poll's first-start logic queues a switch.
  if (!_isPlayingNow()) {
    console.log(`[playlist] idle — not sending ${mode} switch (${reason}). Will align when playback resumes.`);
    _pendingPlaylistSwitch = null;
    return;
  }
  console.log(`[playlist] immediate switch → ${mode} playlist ${playlistKey} (${reason})`);
  playlistCtl.playPlaylist({
    playlistRatingKey: playlistKey,
    plexBase:          cfg.PLEX_BASE,
    plexToken:         cfg.PLEX_TOKEN,
    clientId:          PLEXAMP_PI_ID,
    fetchWithTimeout,
    timeoutMs:         cfg.POLL_TIMEOUT_MS,
  }).then((result) => {
    if (result.ok) {
      _lastCommandedPlaylist = playlistKey;
    } else {
      void refreshPlexampIdentity(true);
      console.warn(`[playlist] switch failed: ${result.reason}; retrying at next natural track boundary`);
      // A transient Plex/Plexamp failure must not permanently strand playback
      // on the wrong source. Preserve the no-mid-song rule by retrying only
      // when the next track naturally changes. Do not resurrect Radio work if
      // TV took ownership while this command was in flight.
      if (_roomOwner === "radio" && !_pendingPlaylistSwitch) {
        _pendingPlaylistSwitch = { mode, playlistKey, queuedAt: Date.now(), reason: `${reason} retry` };
      }
    }
  });
  // Success is immediate; failures re-enter the natural-boundary queue above.
  _pendingPlaylistSwitch = null;
}

function _queuePlaylistSwitch(mode, reason) {
  const playlistKey = playlistCtl.playlistKeyForMode(mode, cfg);
  if (!playlistKey) {
    console.log(`[playlist] would queue ${mode} (${reason}) but PLAYLIST_${mode.toUpperCase()} not configured`);
    _pendingPlaylistSwitch = null;
    return;
  }
  _pendingPlaylistSwitch = { mode, playlistKey, queuedAt: Date.now(), reason };
  console.log(`[playlist] queued switch → ${mode} ${playlistKey} (${reason}, fires at end of current track)`);
}

function _knownBlendSourceMode(blend) {
  const fromKey = playlistCtl.playlistKeyForMode(blend.fromMode, cfg);
  const toKey   = playlistCtl.playlistKeyForMode(blend.toMode, cfg);
  const sourceMatches = mode => (_laneMap[mode] || []).some(lane => lane.key === _lastCommandedPlaylist);
  if (_lastCommandedPlaylist && (_lastCommandedPlaylist === fromKey || sourceMatches(blend.fromMode))) return blend.fromMode;
  if (_lastCommandedPlaylist && (_lastCommandedPlaylist === toKey || sourceMatches(blend.toMode))) return blend.toMode;
  // On a restart we may not know what Plexamp's queue came from. Before the
  // boundary, old is the safest assumption; after it, new is the safest.
  return blend.offsetMin < 0 ? blend.fromMode : blend.toMode;
}

function _syncWeightedMusicBlend(blend, currentTrackKey) {
  // Blend just ended: guarantee the system lands on the incoming block, but still
  // wait for the current song to finish. Any stale weighted decision is replaced.
  if (!blend) {
    if (_musicBlendSession) {
      const finished = _musicBlendSession;
      if (_pendingPlaylistSwitch?.blendBoundaryMs === finished.boundaryMs) {
        _pendingPlaylistSwitch = null;
      }
      if (finished.sourceMode !== finished.toMode) {
        _queuePlaylistSwitch(finished.toMode, `${timeblocks.MUSIC_BLEND_WINDOW_MIN}-minute blend complete`);
      }
      console.log(`[playlist] blend complete ${finished.fromMode}→${finished.toMode}; canonical mode=${finished.toMode}`);
      _musicBlendSession = null;
    }
    return;
  }

  if (!_musicBlendSession || _musicBlendSession.boundaryMs !== blend.boundaryMs) {
    _musicBlendSession = {
      boundaryMs: blend.boundaryMs,
      fromMode: blend.fromMode,
      toMode: blend.toMode,
      sourceMode: _knownBlendSourceMode(blend),
      lastDecisionKey: "",
    };
    console.log(`[playlist] weighted blend started ${blend.fromMode}→${blend.toMode} (${timeblocks.MUSIC_BLEND_WINDOW_MIN} min centered on boundary)`);
  }

  // One decision per track per stage. If a five-minute stage changes while the
  // same song is still playing, re-evaluate once so the next song reflects the
  // newest 80/20, 60/40, 40/60, or 20/80 weighting.
  const decisionKey = `${blend.boundaryMs}:${blend.stageIndex}:${currentTrackKey || "unknown"}`;
  if (_musicBlendSession.lastDecisionKey === decisionKey) return;
  _musicBlendSession.lastDecisionKey = decisionKey;

  let selectedMode = blendPolicy.chooseMode(blend);
  let selectedKey  = playlistCtl.playlistKeyForMode(selectedMode, cfg);

  // A partially configured install should degrade to whichever side exists, not
  // silently kill the handoff. If neither side is configured, stay observer-only.
  if (!selectedKey) {
    const fallbackMode = selectedMode === blend.fromMode ? blend.toMode : blend.fromMode;
    const fallbackKey  = playlistCtl.playlistKeyForMode(fallbackMode, cfg);
    if (!fallbackKey) {
      console.log(`[playlist] blend observer-only: neither ${blend.fromMode} nor ${blend.toMode} playlist is configured`);
      return;
    }
    selectedMode = fallbackMode;
    selectedKey  = fallbackKey;
  }

  if (selectedMode === _musicBlendSession.sourceMode) {
    if (_pendingPlaylistSwitch?.blendBoundaryMs === blend.boundaryMs) _pendingPlaylistSwitch = null;
    console.log(`[playlist] blend ${blend.oldPct}/${blend.newPct} holds ${selectedMode}`);
    return;
  }

  _pendingPlaylistSwitch = {
    mode: selectedMode,
    playlistKey: selectedKey,
    queuedAt: Date.now(),
    reason: `weighted blend ${blend.fromMode}→${blend.toMode} ${blend.oldPct}/${blend.newPct}`,
    blendBoundaryMs: blend.boundaryMs,
  };
  console.log(`[playlist] blend ${blend.oldPct}/${blend.newPct} queued next source → ${selectedMode}`);
}

function _flushPendingPlaylistSwitch(reason) {
  if (!_pendingPlaylistSwitch) return;
  const pending = _pendingPlaylistSwitch;
  const { mode, playlistKey } = pending;

  // Optimistically advance the blend source before the async Plex command. The
  // same poll immediately makes the NEXT weighted decision; without this, it
  // can queue a duplicate switch based on stale source state. Roll back on a
  // failed command if no later decision has moved the source again.
  let previousBlendSource = null;
  if (pending.blendBoundaryMs && _musicBlendSession?.boundaryMs === pending.blendBoundaryMs) {
    previousBlendSource = _musicBlendSession.sourceMode;
    _musicBlendSession.sourceMode = mode;
  }

  console.log(`[playlist] flushing queued ${mode} switch (trigger: ${reason})`);
  playlistCtl.playPlaylist({
    playlistRatingKey: playlistKey,
    plexBase:          cfg.PLEX_BASE,
    plexToken:         cfg.PLEX_TOKEN,
    clientId:          PLEXAMP_PI_ID,
    fetchWithTimeout,
    timeoutMs:         cfg.POLL_TIMEOUT_MS,
  }).then((result) => {
    if (result.ok) {
      _lastCommandedPlaylist = playlistKey;
    } else {
      if (previousBlendSource !== null &&
          _musicBlendSession?.boundaryMs === pending.blendBoundaryMs &&
          _musicBlendSession.sourceMode === mode) {
        _musicBlendSession.sourceMode = previousBlendSource;
      }
      void refreshPlexampIdentity(true);
      console.warn(`[playlist] flush failed: ${result.reason}`);
      // For an ordinary boundary/lane switch, retain the request for the next
      // natural track boundary. Weighted-blend decisions are recalculated from
      // the current clock instead of replaying a stale percentage choice.
      if (_roomOwner === "radio" && !_pendingPlaylistSwitch) {
        if (pending.blendBoundaryMs) {
          const liveBlend = timeblocks.getMusicBlendState(new Date());
          if (liveBlend && liveBlend.boundaryMs === pending.blendBoundaryMs && _musicBlendSession) {
            _musicBlendSession.lastDecisionKey = "";
          }
        } else {
          _pendingPlaylistSwitch = { ...pending, queuedAt: Date.now(), reason: `${pending.reason} retry` };
        }
      }
    }
  });
  _pendingPlaylistSwitch = null;
}

// Current video file path — kept server-side only, never sent to browser via /state
let _currentVideoPath = "";

// ── Plexamp pause/resume ──────────────────────────────────────────────────────
// Only pause Plexamp if it was actively playing when video started.
// Only resume if RSVP Radio was the one that paused it.
//
// Video handoff token: pause/resume requests are asynchronous and can
// complete out of order relative to the actual video state. The token
// solves this:
//   - Every state transition (video start, end, fail) increments the token.
//   - Pause callbacks capture the token when issued and check it on completion.
//   - If the token has changed by the time a pause lands, the pause is stale.
//     The function issues a corrective RESUME — because the actual command
//     already hit Plex and Plexamp is now paused. Without this corrective
//     step, late pauses would silently leave Plexamp paused with no flag set.
// Playback COMMANDS (pause/resume/stop) go DIRECT to Plexamp here, not via
// PLEX_BASE (:32400). The PMS->Plexamp relay stops registering the client after
// an SD reflash, silently dropping every resume-after-video. Verified on-device:
// play to :32500 returns 200 and Plexamp actually plays.
let _plexampPausedByRsvp = !!_persistedRuntime.plexampPausedByRsvp;
let _resumeFallbackIssued = !!_persistedRuntime.resumeFallbackIssued;
let _resumeInFlight = null;
let _wasVideoMode        = !!_persistedRuntime.wasVideoMode;
let _videoHandoffToken   = 0; // incremented on every video state transition

function _bumpVideoHandoffToken() {
  return ++_videoHandoffToken;
}

async function _checkPlexampPlaying() {
  await refreshPlexampIdentity();
  if (!PLEXAMP_PI_ID) return false;
  try {
    const url = `${cfg.PLEX_BASE}/status/sessions?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}`;
    const r   = await fetchWithTimeout(url, 2000);
    if (!r.ok) return false;
    const xml = await r.text();
    // When PLEXAMP_PI_ID is set, only count this client as playing.
    // Avoids picking up Plexamp on a phone or another Pi as if it were ours.
    return plexParser.isPlexampPlaying(xml, { plexampClientId: PLEXAMP_PI_ID });
  } catch { return false; }
}

async function plexampPauseIfPlaying(token) {
  // If the caller did not pass a handoff token, capture the current one.
  // Tokens are only meaningful when invalidated by a later state transition.
  const myToken = token === undefined ? _videoHandoffToken : token;

  const isPlaying = await _checkPlexampPlaying();
  if (!isPlaying) return;
  try {
    const url = `${PLEXAMP_BASE}/player/playback/pause?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}&X-Plex-Target-Client-Identifier=${encodeURIComponent(PLEXAMP_PI_ID)}&X-Plex-Client-Identifier=rsvp-radio&commandID=${Date.now()}`;
    const r = await fetchPlexamp(url, 3000);
    if (!r.ok) {
      console.warn(`[plexamp] pause failed HTTP ${r.status} — not marking paused`);
      return;
    }
    // Pause command succeeded. Check whether it's still relevant.
    if (myToken !== _videoHandoffToken) {
      // The video state has moved on (ended, failed, or another transition fired).
      // The pause already landed on Plex though — Plexamp is now paused. We
      // must issue a corrective resume to undo it, otherwise we leave Plexamp
      // silently paused with _plexampPausedByRsvp=false (no one would resume it).
      console.warn("[plexamp] late pause landed after video state changed — issuing corrective resume");
      try {
        const resumeUrl = `${PLEXAMP_BASE}/player/playback/play?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}&X-Plex-Target-Client-Identifier=${encodeURIComponent(PLEXAMP_PI_ID)}&X-Plex-Client-Identifier=rsvp-radio&commandID=${Date.now()}`;
        const rr = await fetchPlexamp(resumeUrl, 3000);
        // If the corrective resume fails, retain ownership so the next poll can retry.
        // (Plex 4xx/5xx, client unavailable), we cannot silently abandon
        // recovery — Plexamp would stay paused with no flag set, no retry.
        // Set _plexampPausedByRsvp=true so the next normal trigger (parse-null
        // branch, /video-failed, manual mode change) will re-attempt resume
        // through the guarded plexampResumeIfWePaused path.
        if (!rr.ok) {
          console.warn(`[plexamp] corrective resume failed HTTP ${rr.status} — setting paused-by-rsvp flag for retry`);
          _setPlexampPausedByRsvp(true);
        }
      } catch (e) {
        // Same reasoning for network/timeout errors — preserve recovery state.
        console.warn("[plexamp] corrective resume failed:", e.message, "— setting paused-by-rsvp flag for retry");
        _setPlexampPausedByRsvp(true);
      }
      return;
    }
    _setPlexampPausedByRsvp(true);
    console.log("[plexamp] paused by RSVP for video mode");
  } catch (err) {
    console.warn("[plexamp] pause failed:", err.message);
  }
}

async function plexampResumeIfWePaused() {
  if (_radioReturn || _videoMode.active || _videoTransitionInFlight) return false;
  if (!_plexampPausedByRsvp) return true;
  if (_resumeInFlight) return _resumeInFlight;
  _resumeInFlight = (async () => {
    const result = await _resumePlexampConfirmed({
      fallbackIssued: _resumeFallbackIssued,
      markFallback: () => { _resumeFallbackIssued = true; _persistRuntimeState(); },
    });
    if (result.ok) _setPlexampPausedByRsvp(false);
    else console.warn("[plexamp] resume unconfirmed:", result.reason);
    return result.ok;
  })();
  try { return await _resumeInFlight; }
  finally { _resumeInFlight = null; }
}

// ============================================================================
// Admin-triggered local video mode (Pi-local, sticky)
// ----------------------------------------------------------------------------
// Video is triggered from the ADMIN panel (not Plex Web on the Mac). It plays
// through the kiosk's own <video> element via /media/:ratingKey (local files),
// auto-advances through the chosen playlist, and LOOPS -- it keeps playing
// video until Plexamp is started, which is the ONLY override. Because the
// SERVER started video, it never guesses video state from a Plex session:
// while _videoMode.active, the poll SYNTHESIZES lastState from the current clip
// instead of reading /status/sessions.
//
// Sticky transitions:
//   admin picks a video playlist  -> video ON  (Plexamp paused)
//   our Plexamp starts playing    -> video OFF (music wins, stays music)
//   clip ends (frontend beacon)   -> advance to next clip (loop at end)
// ============================================================================
const _savedVideoMode = _persistedRuntime.videoMode;
let _roomOwner = _persistedRuntime.roomOwner;
let _radioReturn = _persistedRuntime.radioReturn || null;
let _radioReturnLastAttempt = 0;
let _videoTransitionInFlight = false;

let _videoMode = _savedVideoMode ? {
  ..._savedVideoMode,
  manualUntil: _savedVideoMode.manualUntil > Date.now() ? _savedVideoMode.manualUntil : 0,
  startedAt: videoEvent.nextVideoStart(_savedVideoMode.startedAt),
  index: Math.min(_savedVideoMode.index || 0, Math.max(0, _savedVideoMode.clips.length - 1)),
} : {
  active:        false,
  playlistKey:   "",
  playlistTitle: "",
  clips:         [],
  index:         0,
  mode:          "",
  startedAt:     0,
  paused:        false,
  manualUntil:   0,
  positionMs: 0, durationMs: 0, repeat: "all", shuffle: false, adaptive: true, autoProgram: false,
};
if (_videoMode.active) _wasVideoMode = true;
let _videoQueueRevision = videoEvent.nextVideoStart();
let _videoPlannedProgram = "";
const VIDEO_UP_NEXT = 4;
let _videoPlanInFlight = false, _videoPlanBackoff = { revision: 0, until: 0 };
const _videoPlanOmit = new Set();
let _videoSeek = null;
let _videoSeekSequence = 0;
let _videoProgressAt = 0;

// Radio may reclaim the room only after TV takeover has observed Plexamp in a
// definite non-playing state. A persisted TV session starts disarmed so a stale
// "playing" timeline after reboot cannot instantly kill TV.
let _radioTakeoverArmed = !_videoMode.active;

function _persistRuntimeState() {
  runtimeState.save({
    plexampPausedByRsvp: _plexampPausedByRsvp,
    wasVideoMode: _wasVideoMode,
    lightsEnabled: typeof _lightsEnabled === "boolean" ? _lightsEnabled : true,
    lightsScene: typeof _lightsScene === "string" ? _lightsScene : "",
    seedMode: _seedMode ? { ..._seedMode } : null,
    manualMode: _manualMode ? { ..._manualMode } : null,
    manualLights: _manualLights ? { ..._manualLights } : null,
    externalHueHold: _externalHueHold,
    automation: { ..._automation },
    roomOwner: _roomOwner,
    videoMode: _videoMode.clips.length ? { ..._videoMode } : null,
    radioReturn: _radioReturn ? { ..._radioReturn } : null,
    resumeFallbackIssued: _resumeFallbackIssued,
    videoResumeIndex: _persistedRuntime.videoResumeIndex,
    steeringEvidence: _steering.evidence(),
    radioRecent: _persistedRuntime.radioRecent,
    radioQueue: _persistedRuntime.radioQueue,
  });
}

function _setPlexampPausedByRsvp(value) {
  if (!value || !_plexampPausedByRsvp) _resumeFallbackIssued = false;
  _plexampPausedByRsvp = !!value;
  _persistRuntimeState();
}

// Set when admin explicitly stops video — tells the frontend to exit video
// immediately and skip the 12s between-clips grace. Auto-expires.
let _videoStopSignal = 0;

// Lights seed: the FIRST song of a session sets the light color by its genre,
// and holds until the next scheduled Hue handoff begins.
// This is decoupled from the schedule/playlist mode on purpose — lights follow
// the opening song's vibe; music keeps following the timeblock schedule.
// Shape: { mode, expiresAt }.
let _seedMode = (_persistedRuntime.seedMode && _persistedRuntime.seedMode.expiresAt > Date.now())
  ? { ..._persistedRuntime.seedMode }
  : null;
let _videoMeta = null; // cached metadata for the current video clip
function _isSeedActive() {
  if (!_seedMode) return false;
  if (Date.now() < _seedMode.expiresAt) return true;
  _seedMode = null;
  _persistRuntimeState();
  return false;
}

function _xmlDecodeAttr(str) {
  return plexParser.decodeXmlEntities(str);
}

function _videoPlaylistMode(title) {
  const neighborhood = videoProgramming.neighborhoodForTitle(title);
  if (neighborhood) return neighborhood.mode;
  const t = String(title || "").toLowerCase();
  if (/r&b|rnb|soul|quiet storm|slow jam|wind ?down|last call/.test(t)) return "rnb";
  if (/^\s*wrap(?:\s+videos?)?\s*$/.test(t)) return "lounge";
  if (/rap|trap|hip[ -]?hop|drill|club|party|twerk|bounce|game[ -]?night/.test(t)) return "rap";
  if (/lounge|cocktail|dinner|daytime|pop|dance|edm|funk|house|cookout|family reunion|throwback|(?:90s|2000s) (?:hits|essentials)/.test(t)) return "lounge";
  if (/lo-?fi|chill|jazz|ambient|study|focus/.test(t)) return "lofi";
  return "";
}

let _playlistAvailability = null;
async function fetchVideoPlaylists() {
  try {
    const url = `${cfg.PLEX_BASE}/playlists?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}`;
    const r = await fetchWithTimeout(url, 4000);
    if (!r.ok) return [];
    const xml = await r.text();
    const out = [];
    const audioKeys = new Set();
    const re = /<Playlist\b([^>]*?)\/?>/gi;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const attrs = m[1];
      const keyM   = /ratingKey="(\d+)"/i.exec(attrs);
      const titleM = /\btitle="([^"]*)"/i.exec(attrs);
      if (!keyM) continue;
      if (/playlistType="audio"/i.test(attrs)) audioKeys.add(keyM[1]);
      if (/playlistType="video"/i.test(attrs)) out.push({ ratingKey: keyM[1], title: titleM ? _xmlDecodeAttr(titleM[1]) : keyM[1] });
    }
    if (/<MediaContainer\b/i.test(xml)) {
      _playlistAvailability = {
        checkedAt: Date.now(),
        missing: ["lofi", "lounge", "rap", "rnb"].filter(mode => {
          const key = playlistCtl.playlistKeyForMode(mode, cfg);
          return !!key && !audioKeys.has(String(key));
        }),
      };
    }
    return out;
  } catch (e) {
    console.warn("[video-mode] fetchVideoPlaylists failed:", e.message);
    return [];
  }
}

async function fetchVideoPlaylistItems(playlistKey) {
  try {
    const url = `${cfg.PLEX_BASE}/playlists/${encodeURIComponent(playlistKey)}/items?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}`;
    const r = await fetchWithTimeout(url, 5000);
    if (!r.ok) return [];
    const xml = await r.text();
    const out = [];
    const re = /<Video\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Video>)/gi;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const attrs = m[1];
      const keyM   = /ratingKey="(\d+)"/i.exec(attrs);
      const titleM = /\btitle="([^"]*)"/i.exec(attrs);
      if (keyM) {
        const file = /<Part\b[^>]*\bfile="([^"]*)"/i.exec(m[2] || "");
        const fileName = file ? _xmlDecodeAttr(file[1]).split(/[\\/]/).pop() : "";
        const title = titleM ? _xmlDecodeAttr(titleM[1]) : keyM[1];
        out.push({ ratingKey: keyM[1], title, durationMs: Number(/\bduration="(\d+)"/i.exec(attrs)?.[1]) || 0, ...(fileName ? { fileName } : {}) });
      }
    }
    return out;
  } catch (e) {
    console.warn("[video-mode] fetchVideoPlaylistItems failed:", e.message);
    return [];
  }
}

// Cache curated video playlists while playback is active. Advancing a clip
// uses the cache rather than making the kiosk wait for a full Plex scan.
const _videoProfilePath = process.env.VIDEO_PROFILE_PATH || path.join(__dirname, "data", "video-profiles.json");
let _videoProfiles = videoProgramming.readVideoProfiles(_videoProfilePath);
let _videoCatalog = new Map();
let _videoCatalogExpires = 0;
let _videoCatalogLoading = null;

function _rememberVideoPlaylist(playlist, clips) {
  const prepared = clips.map(c => ({ ...c, playlistKey: String(playlist.ratingKey), playlistTitle: playlist.title }));
  if (videoProgramming.neighborhoodForTitle(playlist.title) && prepared.length) {
    _videoCatalog.set(String(playlist.ratingKey), prepared);
  }
  return prepared;
}

function _warmVideoCatalog() {
  if (_videoCatalogLoading || Date.now() < _videoCatalogExpires) return;
  _videoCatalogLoading = (async () => {
    const playlists = (await fetchVideoPlaylists()).filter(p => videoProgramming.neighborhoodForTitle(p.title));
    const refreshed = new Map();
    for (let i = 0; i < playlists.length; i += 4) {
      const batch = playlists.slice(i,i+4);
      const items = await Promise.all(batch.map(p => fetchVideoPlaylistItems(p.ratingKey)));
      batch.forEach((p,j) => {
        const prepared = items[j].map(c => ({ ...c, playlistKey: String(p.ratingKey), playlistTitle: p.title }));
        if (prepared.length) {
          refreshed.set(String(p.ratingKey), prepared);
          _videoCatalog.set(String(p.ratingKey), prepared);
        }
      });
    }
    if (refreshed.size) _videoCatalog = refreshed;
    _videoProfiles = videoProgramming.readVideoProfiles(_videoProfilePath);
    _videoCatalogExpires = Date.now() + (refreshed.size ? 30 * 60 * 1000 : 60 * 1000);
  })().catch(error => {
    _videoCatalogExpires = Date.now() + 60 * 1000;
    console.warn("[video-programming] catalog refresh failed:", error.message);
  }).finally(() => { _videoCatalogLoading = null; });
}

async function _plexampStateDirect() {
  await refreshPlexampIdentity();
  if (!PLEXAMP_PI_ID) return "unknown";
  try {
    const url = `${PLEXAMP_BASE}/player/timeline/poll?wait=0&commandID=${Date.now()}`
      + `&X-Plex-Client-Identifier=rsvp-radio`
      + `&X-Plex-Target-Client-Identifier=${encodeURIComponent(PLEXAMP_PI_ID)}`;
    const r = await fetchPlexamp(url, 2000);
    if (!r.ok) return "unknown";
    const xml = await r.text();
    const tl = xml.match(/<Timeline\b[^>]*\btype="music"[^>]*>/i);
    if (!tl) return /<MediaContainer\b/i.test(xml) ? "stopped" : "unknown";
    const stateM = /\bstate="([^"]+)"/i.exec(tl[0]);
    const state = stateM ? String(stateM[1]).toLowerCase() : "unknown";
    return ["playing", "paused", "stopped", "buffering"].includes(state) ? state : "unknown";
  } catch {
    return "unknown";
  }
}

async function _waitForPlexampNotPlaying({ timeoutMs = 4000, pollMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const state = await _plexampStateDirect();
    if (state === "paused" || state === "stopped") return true;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return false;
}

async function _plexampPauseDirect({ preserveExistingPause = false } = {}) {
  const directState = await _plexampStateDirect();
  if (directState === "unknown") {
    console.warn("[video-mode] cannot confirm Plexamp state before TV takeover");
    return false;
  }
  const wasPlaying = directState === "playing" || directState === "buffering";
  if (!wasPlaying) {
    // Switching from one RSVP TV lane/genre to another must not erase the fact
    // that RSVP already paused Plexamp. That flag is needed for video-failure
    // recovery. On a fresh TV start, however, silence means RSVP paused nothing.
    if (!preserveExistingPause) _setPlexampPausedByRsvp(false);
    return true;
  }
  try {
    const url = `${PLEXAMP_BASE}/player/playback/pause?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}&X-Plex-Target-Client-Identifier=${encodeURIComponent(PLEXAMP_PI_ID)}&X-Plex-Client-Identifier=rsvp-radio&commandID=${Date.now()}`;
    const r = await fetchPlexamp(url, 3000);
    if (!r.ok) {
      console.warn(`[video-mode] Plexamp pause HTTP ${r.status}`);
      return false;
    }
    _setPlexampPausedByRsvp(true);
    console.log("[video-mode] paused Plexamp for video");
    return true;
  } catch (e) {
    console.warn("[video-mode] Plexamp pause failed:", e.message);
    return false;
  }
}

// A successful HTTP response is not proof of audible playback. Prefer
// resuming the current track, and preserve the existing verified skipNext
// workaround as a one-shot fallback only when direct playback stays stalled.
async function _resumePlexampConfirmed({ fallbackIssued = false, markFallback = () => {}, active = () => true } = {}) {
  await refreshPlexampIdentity();
  if (!PLEXAMP_PI_ID) return { ok: false, reason: "missing_plexamp_client" };
  const mk = (command) => `${PLEXAMP_BASE}/player/playback/${command}?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}&X-Plex-Target-Client-Identifier=${encodeURIComponent(PLEXAMP_PI_ID)}&X-Plex-Client-Identifier=rsvp-radio&commandID=${Date.now()}`;
  const waitPlaying = async () => {
    const deadline = Date.now() + 1800;
    let state;
    do {
      state = await _plexampStateDirect();
      if (state === "playing" || state === "unknown") return state;
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() <= deadline);
    return state;
  };
  try {
    let state = await _plexampStateDirect();
    if (state === "playing") return { ok: true };
    if (state === "unknown") return { ok: false, reason: "plexamp_state_unavailable" };
    if (!active()) return { ok:false, reason:"cancelled" };
    const play = await fetchPlexamp(mk("play"), 3000);
    if (!play.ok) return { ok: false, reason: `plexamp_play_http_${play.status}` };
    state = await waitPlaying();
    if (state === "playing") return { ok: true };
    if (state === "unknown") return { ok: false, reason: "plexamp_state_unavailable" };
    if (!fallbackIssued && active()) {
      // Record intent before dispatch: an ambiguous timeout must not cause
      // repeated skips on subsequent polls or after a restart.
      markFallback();
      const skip = await fetchPlexamp(mk("skipNext"), 3000);
      if (!skip.ok) return { ok: false, reason: `plexamp_skip_http_${skip.status}` };
      if (!active()) return { ok:false, reason:"cancelled" };
      await fetchPlexamp(mk("play"), 3000);
      if (await waitPlaying() === "playing") return { ok: true };
    }
    return { ok: false, reason: "plexamp_playback_unconfirmed" };
  } catch (error) {
    return { ok: false, reason: "plexamp_command_failed" };
  }
}

function _requestRadioReturn(recoveringPause = false) {
  if (_radioReturn) return _radioReturn;
  if (_resumeInFlight || (!recoveringPause &&
      (_videoTransitionInFlight || (!_videoMode.active && _roomOwner !== "tv")))) return null;

  _radioReturn = {
    id: String(videoEvent.nextVideoStart(_videoMode.startedAt)),
    kioskConfirmed: false,
    fallbackIssued: false,
    error: "",
  };
  _radioReturnLastAttempt = 0;
  _videoMode.active = false;
  _videoMode.manualUntil = 0;
  _roomOwner = "radio";
  _videoQueueRevision++;
  _videoSeek = null;
  _wasVideoMode = false;
  _radioTakeoverArmed = false;
  _videoStopSignal = Date.now();
  _pendingPlaylistSwitch = null;
  _musicBlendSession = null;
  _steering.cancelPending();
  _videoMeta = null;
  _prevPollTrack = null;
  _bumpVideoHandoffToken();
  _persistRuntimeState();
  // Publish silence first. The kiosk acknowledges its own video element has
  // stopped before the receiver can be commanded to play.
  lastState = _idleState({ ...featuresNow(), error: "" });
  return _radioReturn;
}

async function _completeRadioReturn() {
  const request = _radioReturn;
  if (!request || !request.kioskConfirmed || Date.now() - _radioReturnLastAttempt < 2000) return;
  _radioReturnLastAttempt = Date.now();
  const result = await _resumePlexampConfirmed({
    active: () => _radioReturn === request,
    fallbackIssued: request.fallbackIssued,
    markFallback: () => { request.fallbackIssued = true; _persistRuntimeState(); },
  });
  if (_radioReturn !== request) return;
  if (result.ok) {
    _radioReturn = null;
    _setPlexampPausedByRsvp(false);
    _firstStartAligned = false;
    console.log("[video-mode] confirmed TV -> Radio handoff complete");
  } else {
    request.error = result.reason;
    _persistRuntimeState();
  }
}

async function enterVideoMode(playlistKey, {
  ratingKey = "", resumeQueue = false, selectedIndex = null, autoProgram = false, adaptiveDefaults = false, manualSelection = false,
} = {}) {
  if (_resumeInFlight || _radioReturn || _videoTransitionInFlight || _videoAdvanceInFlight) return { ok: false, reason: "handoff_in_progress" };
  _videoTransitionInFlight = true;
  const handoffToken = _videoHandoffToken;
  try {
  const previous = _videoMode;
  const [clips, playlists] = resumeQueue
    ? [previous.clips.slice(), [{ ratingKey: previous.playlistKey, title: previous.playlistTitle }]]
    : await Promise.all([fetchVideoPlaylistItems(playlistKey), fetchVideoPlaylists()]);
  const playlist = playlists.find(p => p.ratingKey === String(playlistKey));
  if (!playlist || !clips.length) return { ok: false, reason: "empty_or_unreadable_playlist" };
  const title = playlist.title;
  let selected = ratingKey ? clips.findIndex(c => c.ratingKey === ratingKey) : selectedIndex;
  if (autoProgram && selected === null && !resumeQueue) {
    const records = videoSkipTracker.snapshot();
    const startDate = new Date();
    const eligible = clips.map((clip,index) => ({ clip,index }))
      .filter(({clip}) => (records[clip.ratingKey]?.strikes || 0) < 5 &&
        (manualSelection || videoProgramming.videoEraEligible(videoProgramming.videoProfile(clip, _videoProfiles).era, startDate)));
    if (!eligible.length) return { ok: false, reason: "no_eligible_videos" };
    const alternatives = eligible.filter(({clip}) => clip.ratingKey !== previous.clips[previous.index]?.ratingKey);
    const choices = alternatives.length ? alternatives : eligible;
    const fresh = new Set(videoProgramming.unplayedVideoClips(
      choices.map(({clip}) => clip), records, new Date(),
      [..._videoCatalog.values()].flat().concat(clips)).map(clip => String(clip.ratingKey)));
    const unplayed = choices.filter(({clip}) => fresh.has(String(clip.ratingKey)));
    const pool = unplayed.length ? unplayed : choices;
    selected = pool[Math.floor(Math.random() * pool.length)].index;
  }
  if (selected !== null && (!Number.isInteger(selected) || selected < 0 || selected >= clips.length)) return { ok: false, reason: "invalid_clip" };

  const roomMode = _isManualActive() ? _manualMode.mode : blockModeForNow();
  const playlistMode = _videoPlaylistMode(title) || roomMode;
  if (handoffToken !== _videoHandoffToken) return { ok: false, reason: "handoff_superseded" };

  // Handoff is atomic from the system's perspective: silence Radio first, then
  // publish TV ownership. Preserve the pause flag when TV already owns playback.
  //
  // On a fresh Radio -> TV handoff, do not publish TV until the direct Plexamp
  // receiver has actually reported a non-playing state. This prevents the
  // previous "bounce" where a stale playing timeline was mistaken for a human
  // Radio override immediately after RSVP itself sent Pause.
  trackDJ?.suspend();
  const freshTakeover = !previous.active;
  if (freshTakeover) _radioTakeoverArmed = false;
  if (!await _plexampPauseDirect({ preserveExistingPause: previous.active })) {
    return { ok: false, reason: "plexamp_pause_failed" };
  }
  if (freshTakeover && !await _waitForPlexampNotPlaying()) {
    console.warn("[video-mode] Plexamp pause did not settle; keeping Radio ownership");
    // This was never a completed TV handoff, so do NOT use the normal
    // resume-after-video path (it intentionally skipNexts). If Plexamp is still
    // playing, the pause never took and there is nothing to recover. If the
    // receiver is unreachable, keep the paused-by-RSVP flag so the ordinary
    // recovery loop can repair a pause that may have landed.
    const failedState = await _plexampStateDirect();
    if (failedState === "playing") _setPlexampPausedByRsvp(false);
    return { ok: false, reason: "plexamp_pause_unconfirmed" };
  }
  if (handoffToken !== _videoHandoffToken) {
    if (_roomOwner === "radio" && _plexampPausedByRsvp) _requestRadioReturn(true);
    return { ok: false, reason: "handoff_superseded" };
  }
  if (freshTakeover) _radioTakeoverArmed = true;

  // TV owns playback now. Any queued/active Radio blend decision was calculated
  // for a medium that is no longer playing and must never fire later as stale work.
  _pendingPlaylistSwitch = null;
  _musicBlendSession = null;
  _steering.cancelPending();
  _prevPollTrack = null;

  const savedIndex = resumeQueue ? previous.index : undefined;
  const startIndex = selected ?? (Number.isInteger(savedIndex) && savedIndex >= 0 && savedIndex < clips.length ? savedIndex : 0);
  const positionMs = resumeQueue && selected === null ? previous.positionMs || 0 : 0;
  const useAuto = resumeQueue ? !!previous.autoProgram :
    autoProgram && (adaptiveDefaults || previous.adaptive !== false) && !!videoProgramming.neighborhoodForTitle(title);
  const prepared = resumeQueue ? clips : _rememberVideoPlaylist(playlist, clips);
  const playbackQueue = useAuto && !resumeQueue ? [prepared[startIndex]] : prepared;
  const manualUntil = resumeQueue ? previous.manualUntil : useAuto && manualSelection ? Date.now() + 4*60*60*1000 : 0;
  const manualTitle = manualUntil ? (resumeQueue ? previous.manualTitle : title) : "";
  _videoMode = {
    active: true, playlistKey: prepared[startIndex]?.playlistKey || String(playlistKey), playlistTitle: prepared[startIndex]?.playlistTitle || title, clips: playbackQueue,
    index: useAuto && !resumeQueue ? 0 : startIndex, mode: _videoPlaylistMode(prepared[startIndex]?.playlistTitle) || playlistMode, startedAt: videoEvent.nextVideoStart(previous.startedAt),
    paused: false, manualUntil, manualTitle, positionMs,
    durationMs: resumeQueue && selected === null ? previous.durationMs || 0 : 0,
    repeat: adaptiveDefaults ? "all" : previous.repeat || "all",
    shuffle: adaptiveDefaults ? false : !!previous.shuffle,
    adaptive: adaptiveDefaults || previous.adaptive !== false,
    autoProgram: useAuto,
  };
  _videoSkipPressure = { count: 0, lastAt: 0 };
  _videoPlannedProgram = resumeQueue ? "" : videoProgramming.videoProgramKey(_videoMode);
  if (!resumeQueue) _videoPlanOmit.clear();
  _videoProgressAt = 0;
  _videoSeek = null;
  if (_videoMode.shuffle && !resumeQueue) _shuffleVideoUpcoming();
  if (_videoMode.autoProgram) _warmVideoCatalog();
  _videoQueueRevision++;
  _roomOwner = "tv";
  _wasVideoMode = true;
  _videoStopSignal = 0;
  _videoMeta = null;
  _bumpVideoHandoffToken();
  _persistRuntimeState();
  console.log(`[video-mode] ON -> "${title}" (${clips.length} clips), lights=${_videoMode.mode}${manualUntil ? `, manual-until=${new Date(manualUntil).toISOString()}` : ""}`);
  return { ok: true, clips: _videoMode.clips.length, title: _videoMode.playlistTitle, mode: _videoMode.mode, manualUntil };
  } finally {
    _videoTransitionInFlight = false;
  }
}

async function _switchVideoToMode(mode) {
  const playlists = (await fetchVideoPlaylists()).filter((p) => _videoPlaylistMode(p.title) === mode);
  if (!playlists.length) return false;
  const preferred = playlists.find((p) => p.ratingKey !== _videoMode.playlistKey) || playlists[0];
  const r = await enterVideoMode(preferred.ratingKey);
  return !!r.ok;
}

let _videoSkipPressure = { count: 0, lastAt: 0 };

function _shuffleVideoUpcoming() {
  const slots = [];
  for (let i = _videoMode.index + 1; i < _videoMode.clips.length; i++) {
    if (!_videoMode.clips[i].manual) slots.push(i);
  }
  for (let i = slots.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = slots[i], b = slots[j];
    [_videoMode.clips[a], _videoMode.clips[b]] = [_videoMode.clips[b], _videoMode.clips[a]];
  }
}

function _selectVideoIndex(index) {
  if (_videoMode.autoProgram && index > 48) {
    const trim = index - 48;
    _videoMode.clips = _videoMode.clips.slice(trim);
    index -= trim;
  }
  _videoMode.index = index;
  const clip = _videoMode.clips[index];
  if (clip?.playlistTitle && clip?.playlistKey) {
    _videoMode.playlistTitle = clip.playlistTitle;
    _videoMode.playlistKey = clip.playlistKey;
    _videoMode.mode = _videoPlaylistMode(clip.playlistTitle) || _videoMode.mode;
  }
  _videoMode.startedAt = videoEvent.nextVideoStart(_videoMode.startedAt);
  _videoMode.paused = false;
  _videoMode.positionMs = 0;
  _videoMode.durationMs = 0;
  _videoProgressAt = 0;
  _videoSeek = null;
  _videoMeta = null;
  _videoQueueRevision++;
  _bumpVideoHandoffToken();
  _persistRuntimeState();
}

function _withVideoSource(clip) {
  return { ...clip, playlistKey: clip.playlistKey || _videoMode.playlistKey,
    playlistTitle: clip.playlistTitle || _videoMode.playlistTitle };
}

function _discardVideoAutoFuture(programKey = "") {
  if (!_videoMode.autoProgram) return;
  const clips = _videoMode.clips;
  const start = _videoMode.index + 1;
  clips.splice(start, clips.length - start, ...clips.slice(start).filter(c => c.manual || (programKey && c.programKey === programKey)));
}

// Clock changes invalidate automatic lookahead, never the playing clip or
// deliberately queued requests. Checking both planner and advance closes the
// race where an old queue was filled before the boundary.
function _syncVideoProgram(date = new Date()) {
  if (!_videoMode.autoProgram || !_videoMode.adaptive || !_automation.enabled || _videoMode.repeat !== "all" || _videoMode.shuffle) return;
  const key = videoProgramming.videoProgramKey(_videoMode,date);
  if (_videoPlannedProgram === key) return;
  _videoPlannedProgram = key;
  if (_videoMode.manualUntil <= date.getTime()) {
    _videoMode.manualUntil = 0;
    _videoMode.manualTitle = "";
  }
  _discardVideoAutoFuture(key);
  _videoQueueRevision++;
  _persistRuntimeState();
}
function _videoProgramOptions(date = new Date()) {
  return { date, respectProgram: true, manualTitle: _videoMode.manualUntil > date.getTime() ? _videoMode.manualTitle : "" };
}

// Predict the next four clips locally using the same compatibility scorer.
// Existing manual entries own their positions. Commit only against the same
// playback/revision, so a remote edit or a handoff cannot be overwritten.
async function _fillVideoQueue() {
  const state = _videoMode;
  if (_videoPlanInFlight || _videoCatalogLoading || _videoTransitionInFlight ||
      _videoAdvanceInFlight || _radioReturn || !state.active || _roomOwner !== "tv" ||
      !state.autoProgram || !state.adaptive || !_automation.enabled || state.repeat !== "all" ||
      state.shuffle || !state.clips.length) return;
  _syncVideoProgram();
  const programOptions = _videoProgramOptions();
  const programKey = videoProgramming.videoProgramKey(state,programOptions.date);
  const needed = VIDEO_UP_NEXT - (state.clips.length - state.index - 1);
  if (needed <= 0) return;
  const revision = _videoQueueRevision;
  if (_videoPlanBackoff.revision === revision && Date.now() < _videoPlanBackoff.until) return;
  _videoPlanInFlight = true;
  const valid = () => state === _videoMode && state.active && _roomOwner === "tv" &&
    revision === _videoQueueRevision && programKey === videoProgramming.videoProgramKey(state) && !_videoAdvanceInFlight && !_videoTransitionInFlight && !_radioReturn;
  try {
    const catalog = [..._videoCatalog.values()].flat();
    if (!catalog.length) return;
    const durations = new Map(catalog.map(c => [String(c.ratingKey), c.durationMs || 0]));
    const sequence = state.clips.map(c => ({..._withVideoSource(c), durationMs:c.durationMs || durations.get(String(c.ratingKey)) || 0}));
    const added = [];
    const records = videoSkipTracker.snapshot();
    for (let i = 0; i < needed && valid(); i++) {
      const anchor = sequence.at(-1);
      const remaining = Math.max(0,(state.durationMs || sequence[state.index]?.durationMs || 0)-(state.positionMs || 0));
      const projectedDate = new Date(programOptions.date.getTime() + remaining + sequence.slice(state.index+1).reduce((sum,c)=>sum+(c.durationMs || 0),0));
      const exclude = new Set([...sequence.slice(-50).map(c => String(c.ratingKey)), ..._videoPlanOmit]);
      const result = await videoProgramming.chooseVideoTrack({
        clips: catalog.filter(c => !exclude.has(String(c.ratingKey))),
        current: anchor, history: sequence.slice(0,-1),
        profiles: _videoProfiles, records, skips: 0, ..._videoProgramOptions(projectedDate),
        skipThreshold: cfg.SKIP_STEER_THRESHOLD,
      });
      if (!result?.clip) break;
      const clip = { ...result.clip, programKey:videoProgramming.videoProgramKey(state,projectedDate) };
      added.push(clip);
      sequence.push(clip);
    }
    if (!valid()) return;
    if (added.length) {
      state.clips.push(...added);
      _videoQueueRevision++;
      _persistRuntimeState();
    }
    if (added.length < needed) _videoPlanBackoff = { revision: _videoQueueRevision, until: Date.now()+30000 };
  } catch (error) {
    console.warn("[video-programming] Up Next planning failed:", error.message);
    _videoPlanBackoff = { revision, until: Date.now()+30000 };
  } finally { _videoPlanInFlight = false; }
}

async function _chooseAutoVideo() {
  _warmVideoCatalog();
  const instance = videoEvent.activePlaybackId(_videoMode);
  const current = _videoMode.clips[_videoMode.index];
  if (!current) return null;
  if (!_videoCatalog.size && _videoCatalogLoading) await _videoCatalogLoading;
  if (!_videoMode.active || videoEvent.activePlaybackId(_videoMode) !== instance) return null;
  const manualKeys = new Set(_videoMode.clips.slice(_videoMode.index+1).filter(c=>c.manual).map(c=>String(c.ratingKey)));
  const result = await videoProgramming.chooseVideoTrack({
    clips: [..._videoCatalog.values()].flat().filter(c => !_videoPlanOmit.has(String(c.ratingKey)) && !manualKeys.has(String(c.ratingKey))),
    current: _withVideoSource(current),
    history: _videoMode.clips.slice(0, _videoMode.index).map(_withVideoSource),
    profiles: _videoProfiles, records: videoSkipTracker.snapshot(), ..._videoProgramOptions(),
    skips: _videoSkipPressure.count, skipThreshold: cfg.SKIP_STEER_THRESHOLD,
    pick: _lanePickFn,
  });
  if (!_videoMode.active || videoEvent.activePlaybackId(_videoMode) !== instance) return null;
  if (result && _videoSkipPressure.count >= cfg.SKIP_STEER_THRESHOLD) _videoSkipPressure.count = 0;
  return result?.clip || null;
}

let _videoAdvanceInFlight = false;
async function advanceVideoMode({ skipped = false } = {}) {
  if (_videoAdvanceInFlight || _videoTransitionInFlight || !_videoMode.active || !_videoMode.clips.length) return;
  _videoAdvanceInFlight = true;
  try {
    const finished = _videoMode.clips[_videoMode.index];
    const pct = _videoMode.durationMs > 0 ? Math.min(1, _videoMode.positionMs / _videoMode.durationMs) : 0;
    if (finished) {
      const item = { ratingKey: finished.ratingKey, title: finished.title, artist: finished.artist || "", fileName: finished.fileName || "" };
      try {
        if (skipped) videoSkipTracker.recordSkip(item, pct);
        else videoSkipTracker.recordPlay(item);
      } catch (_) {}
      if (skipped && pct < 0.40 && _videoMode.autoProgram && _videoMode.adaptive && _automation.enabled) {
        const now = Date.now();
        if (now - _videoSkipPressure.lastAt > cfg.STEERING_SKIP_WINDOW_MS) _videoSkipPressure.count = 0;
        _videoSkipPressure.lastAt = now;
        _videoSkipPressure.count++;
      } else _videoSkipPressure.count = 0;
    }
    _syncVideoProgram();
    let next = _videoMode.index + 1;
    if (!skipped && _videoMode.repeat === "one") next = _videoMode.index;

    // A deliberate queued selection, repeat-one, and repeat-off override
    // adaptive programming. Otherwise renew the next video at its boundary.
    const nextClip = _videoMode.clips[next];
    const autoAdvance = (_videoMode.repeat === "all" || (skipped && _videoMode.repeat === "one")) &&
      _videoMode.autoProgram && _videoMode.adaptive && _automation.enabled && !nextClip?.manual;
    const nextPlayedToday = autoAdvance && nextClip && !videoProgramming.unplayedVideoClips(
      [nextClip], videoSkipTracker.snapshot(), new Date(),
      [..._videoCatalog.values()].flat().concat(_videoMode.clips)).length;
    const skipPivot = _videoSkipPressure.count >= cfg.SKIP_STEER_THRESHOLD;
    const nextIneligible = autoAdvance && nextClip && !videoProgramming.videoQueueEligible(_withVideoSource(nextClip),_withVideoSource(finished),_videoProfiles,new Date(),_videoProgramOptions().manualTitle);
    if (nextIneligible) _discardVideoAutoFuture();
    if (autoAdvance && (!nextClip || nextPlayedToday || skipPivot || nextIneligible)) {
      const instance = videoEvent.activePlaybackId(_videoMode);
      const chosen = await _chooseAutoVideo();
      if (!_videoMode.active || videoEvent.activePlaybackId(_videoMode) !== instance) return;
      // Keep the advertised next item when the selector can offer only another
      // already-played fallback. Still steer on deliberate skips and prefer
      // a genuinely fresh alternative whenever one becomes available.
      const chosenFresh = chosen && videoProgramming.unplayedVideoClips(
        [chosen], videoSkipTracker.snapshot(), new Date(),
        [..._videoCatalog.values()].flat().concat(_videoMode.clips)).length > 0;
      if (chosen && (!nextClip || skipPivot || chosenFresh || nextIneligible)) {
        const played = _videoMode.clips.slice(0, _videoMode.index + 1).slice(-48);
        const manual = _videoMode.clips.slice(next).filter(clip => clip.manual);
        _videoMode.clips = [...played, chosen, ...manual];
        next = played.length;
      }
    }
    if (nextIneligible && next >= _videoMode.clips.length) {
      _videoMode.positionMs=0;
      await exitVideoMode("admin-stop");
      return;
    }
    if (next >= _videoMode.clips.length) {
      const blockedWrap = autoAdvance && !_videoProgramOptions().manualTitle &&
        !videoProgramming.videoEraEligible(videoProgramming.videoProfile(_videoMode.clips[0], _videoProfiles).era, new Date());
      if (blockedWrap || _videoMode.repeat === "off" || (_videoMode.autoProgram && _videoMode.adaptive &&
          (videoSkipTracker.getStatus(finished?.ratingKey)?.strikes || 0) >= 5)) {
        _videoMode.positionMs = 0;
        await exitVideoMode("admin-stop");
        return;
      }
      next = 0;
    }
    _selectVideoIndex(next);
  } finally {
    _videoAdvanceInFlight = false;
  }
}

function prevVideoMode() {
  if (!_videoMode.active || !_videoMode.clips.length) return;
  _selectVideoIndex(_videoMode.positionMs > 3000 ? _videoMode.index : Math.max(0, _videoMode.index - 1));
}

function setVideoPaused(paused) {
  if (!_videoMode.active) return false;
  if (_videoTransitionInFlight || _videoAdvanceInFlight) return false;
  _videoMode.paused = !!paused;
  _persistRuntimeState();
  console.log(`[video-mode] ${_videoMode.paused ? "paused" : "resumed"} [${_videoMode.index + 1}/${_videoMode.clips.length}]`);
  return true;
}

async function exitVideoMode(reason) {
  if (!_videoMode.active) {
    if (reason === "admin-stop" && _videoTransitionInFlight) _bumpVideoHandoffToken();
    return;
  }
  console.log(`[video-mode] OFF (${reason})`);
  _videoMode.active = false;
  _videoMode.manualUntil = 0;
  _videoQueueRevision++;
  _videoSeek = null;
  _wasVideoMode = false;
  _radioTakeoverArmed = false;
  _bumpVideoHandoffToken();
  if (reason === "plexamp-override") {
    // Human explicitly started Radio; that explicit start owns the handoff.
    _roomOwner = "radio";
    _setPlexampPausedByRsvp(false);
  } else {
    if (reason === "admin-stop") _videoStopSignal = Date.now();
    // Sticky ownership: stopping TV leaves TV active/silent. Radio returns
    // only when a human explicitly starts Plexamp.
    _setPlexampPausedByRsvp(false);
  }
  _persistRuntimeState();
}

// Fetch + parse a video clip's display metadata. Video clips are <Video> items
// whose title tag is INCONSISTENT (sometimes clean "CHANEL", sometimes the full
// "Artist - Title (Club)"). The file path is the most reliable source and
// usually follows "Artist - Title (Clean|Dirty|Club).ext", so we parse that
// FIRST:
//   line 1 (title)  = part after the first " - ", trailing "(...)" tag stripped
//   line 2 (artist) = part before the first " - "
//   line 3 (album)  = the playlist name (set by the caller)
//
// Anything the filename does not supply (e.g. clips not following the naming
// convention, or where Plex exposes the item as <Track> rather than <Video>)
// falls back to the element's tag attributes — title and grandparentTitle —
// so the card never shows a blank artist when Plex actually knows it.
const _videoLabels = videoMedia.labelsForVideo;
const _videoMediaManifest = videoMedia.readVideoMediaManifest(process.env.VIDEO_MEDIA_PATH || path.join(__dirname,"data","video-media.json"));
const _externalVideoMetadata = videoMedia.createExternalMetadata();
function _videoPresentation(labels, file) {
  const verified = _videoMediaManifest.metadata(file);
  if (verified) return {...verified,artUrl:videoMedia.appleArtUrl(verified.artwork) ? "/video-art?url="+encodeURIComponent(verified.artwork) : "/video-cover/"+verified.releaseGroup};
  const local = trackDJ?.status()?.catalog === "ready" ? trackDJ.albumInfo(labels.artist,labels.lookupTitle) : null;
  const art = local && !/www\.|https?:\/\/|\.com\b/i.test(local.album || "") ? buildPlexArtUrl(local.thumb) : "";
  if (art) return {...local,artUrl:"/art?url="+encodeURIComponent(art)};
  const external = process.env.RSVP_INTEGRATION_TEST === "1" ? null : _externalVideoMetadata.find(labels);
  return external ? {...external,artUrl:external.artwork ? "/video-art?url="+encodeURIComponent(external.artwork) : "/video-cover/"+external.releaseGroup} : null;
}

async function _fetchVideoMeta(ratingKey) {
  try {
    const url = `${cfg.PLEX_BASE}/library/metadata/${encodeURIComponent(ratingKey)}?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}`;
    const r = await fetchWithTimeout(url, 3000);
    if (!r.ok) return null;
    const xml = await r.text();
    // Match whichever metadata element Plex returns — <Video> for video items,
    // but some libraries (and the test stub) expose it as <Track>.
    const item = (xml.match(/<(?:Video|Track)\b[^>]*>/i) || [""])[0];
    const attr = (seg, re) => { const m = re.exec(seg); return m ? _xmlDecodeAttr(m[1]) : ""; };
    const tagTitle  = attr(item, /\btitle="([^"]*)"/i);
    const tagArtist = attr(item, /\bgrandparentTitle="([^"]*)"/i);
    const thumb     = attr(item, /\bthumb="([^"]*)"/i) || attr(item, /\bart="([^"]*)"/i);
    const partFile  = attr(xml, /<Part\b[^>]*\bfile="([^"]*)"/i);

    const labels = _videoLabels(partFile, tagTitle, tagArtist);
    const duration = parseInt(attr(xml, /<Part\b[^>]*\bduration="(\d+)"/i) || attr(item, /\bduration="(\d+)"/i) || "0", 10) || 0;
    const bytes = Number(attr(xml, /<Part\b[^>]*\bsize="(\d+)"/i)) || 0;
    return { ratingKey: String(ratingKey), ...labels, thumb, duration, fileName:partFile, bytes };
  } catch { return null; }
}

async function _videoModeState({ bass, energy }) {
  const clip = _videoMode.clips[_videoMode.index] || {};
  const ratingKey = clip.ratingKey || "";
  const playbackId = videoEvent.activePlaybackId(_videoMode);
  const mode = _videoMode.mode || blockModeForNow();

  // Pull the clip's real metadata. Title/artist come from the file path
  // (parsed in _fetchVideoMeta); the playlist name is line 3 (album). Cache per
  // clip so we don't re-fetch every 2s poll while the same clip plays.
  let meta = null;
  if (ratingKey) {
    if (_videoMeta && _videoMeta.ratingKey === ratingKey) meta = _videoMeta;
    else { meta = await _fetchVideoMeta(ratingKey); _videoMeta = meta; }
  }
  // A late metadata response must not combine the previous clip with a new playback ID.
  if (playbackId !== videoEvent.activePlaybackId(_videoMode)) return _videoMode.active ? lastState : _idleState({ bass, energy, error: "" });
  const labels = meta || _videoLabels(clip.fileName,clip.title);
  const albumInfo = _videoPresentation(labels, meta?.fileName || clip.fileName);
  const volumeGain = _videoMediaManifest.volume(meta?.fileName || clip.fileName,meta?.bytes);
  const paused  = !!_videoMode.paused;
  return {
    appState: paused ? "VIDEO_PAUSED" : "VIDEO_PLAYING",
    media: {
      type:         "video",
      playerState:  paused ? "paused" : "playing",
      title:        albumInfo?.title || labels.title,
      artist:       albumInfo?.artist || labels.artist,
      album:        albumInfo?.album || "",                            // matched music album, not playlist
      neighborhood: videoProgramming.neighborhoodForTitle(_videoMode.playlistTitle)?.name || "",
      ratingKey,
      playbackId,
      artUrl:       albumInfo?.artUrl || "",
      volumeGain,
      mediaUrl:     ratingKey ? `/media/${ratingKey}` : "",
      viewOffsetMs: _videoMode.positionMs || 0,
      durationMs: _videoMode.durationMs || (meta && meta.duration) || 0,
      seek: _videoSeek,
    },
    mode:         {
      current: mode,
      source: _videoMode.autoProgram ? "video-session" : "manual",
      manualExpiresAt: 0,
    },
    video:        { phase: paused ? "paused" : "playing" },
    intelligence: _computeIntelligence(ratingKey, null, videoSkipTracker),
    plexamp:      { pausedByRsvpVideo: _plexampPausedByRsvp },
    music: {
      desiredPlaylist:       "",
      lastCommandedPlaylist: _lastCommandedPlaylist,
      commandAligned:        true,
    },
    steering:     _steering.snapshot(),
    automation:   { ..._automation },
    features:     { bass, energy },
    updatedAt:    Date.now(),
    error:        "",
    videoMode: {
      playlist: _videoMode.playlistTitle,
      index:    _videoMode.index,
      total:    _videoMode.clips.length,
      paused,
    },
  };
}

// Cached playback uses the same programming and reputation logic as Plex sessions.
async function _plexampTimelineState() {
  await refreshPlexampIdentity();
  const empty = { playerState: "unknown", ratingKey: "", viewOffsetMs: 0, durationMs: 0 };
  if (!PLEXAMP_PI_ID) return empty;
  try {
    const url = `${PLEXAMP_BASE}/player/timeline/poll?wait=0&commandID=${Date.now()}`
      + `&X-Plex-Client-Identifier=rsvp-radio`
      + `&X-Plex-Target-Client-Identifier=${encodeURIComponent(PLEXAMP_PI_ID)}`;
    const r = await fetchPlexamp(url, 2000);
    if (!r.ok) return empty;
    const xml = await r.text();
    const tl = plexQueue.parseMusicTimeline(xml);
    if (!tl) return /<MediaContainer\b/i.test(xml) ? { ...empty, playerState: "stopped" } : empty;
    return {
      playerState: tl.state || "unknown", ratingKey: tl.ratingKey, queueId: tl.queueId,
      viewOffsetMs: tl.time || 0, durationMs: tl.duration || 0,
    };
  } catch { return empty; }
}

async function _fetchTrackMeta(ratingKey) {
  try {
    const url = `${cfg.PLEX_BASE}/library/metadata/${encodeURIComponent(ratingKey)}?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}`;
    const r = await fetchWithTimeout(url, 3000);
    if (!r.ok) return null;
    const xml = await r.text();
    const seg = (xml.match(/<Track\b[^>]*>/i) || xml.match(/<Directory\b[^>]*>/i) || [""])[0];
    if (!seg) return null;
    const get = (re) => { const m = re.exec(seg); return m ? _xmlDecodeAttr(m[1]) : ""; };
    const title  = get(/\btitle="([^"]*)"/i);
    if (!title) return null;
    return {
      ratingKey: String(ratingKey),
      title,
      artist:   get(/\bgrandparentTitle="([^"]*)"/i) || get(/\bparentTitle="([^"]*)"/i),
      album:    get(/\bparentTitle="([^"]*)"/i),
      thumb:    get(/\bthumb="([^"]*)"/i) || get(/\bparentThumb="([^"]*)"/i) || get(/\bgrandparentThumb="([^"]*)"/i),
      duration: parseInt(get(/\bduration="(\d+)"/i) || "0", 10) || 0,
    };
  } catch { return null; }
}

// ── Skip detection state ──────────────────────────────────────────────────────
let _cachedTrackMeta = null;
let _prevPollTrack = null; // { ratingKey, title, artist, scrobbled, isVideo }
let _pollInFlight  = false;

// ── Play-count dedup (fixes double redemption) ────────────────────────────────
// A single track-end can be reported by TWO independent paths: the poll's
// clean-play detection (recordSkip with pct >= 0.70 → recordPlay) and the
// Plex /plex webhook's media.scrobble (→ recordPlay). With no dedup, the same
// play was counted twice — plays += 2 AND strikes -= 2, which over-redeems a
// benched song back into rotation. The skip-tracker is a pure counter (its
// unit tests require every recordPlay to count), so dedup lives HERE, at the
// orchestration layer that owns both sources. Keyed by ratingKey + time:
// within PLAY_DEDUP_MS, the second report of the same track-end is dropped.
// Skips are single-source (only the poll records them) so they are NOT gated.
const PLAY_DEDUP_MS = Number(process.env.PLAY_DEDUP_MS) || 15000;
const _recentPlays  = new Map(); // ratingKey -> ts of last counted play
function _playAlreadyCounted(ratingKey) {
  if (!ratingKey) return false;
  const ts = _recentPlays.get(ratingKey);
  return ts !== undefined && (Date.now() - ts) < PLAY_DEDUP_MS;
}
function _markPlayCounted(ratingKey) {
  if (!ratingKey) return;
  const nowTs = Date.now();
  _recentPlays.set(ratingKey, nowTs);
  // Opportunistic prune so the map can't grow unbounded over a long run.
  if (_recentPlays.size > 256) {
    const cutoff = nowTs - PLAY_DEDUP_MS;
    for (const [k, t] of _recentPlays) if (t < cutoff) _recentPlays.delete(k);
  }
}

// Stopping is not a dislike. Credit completed listening once; otherwise leave reputation alone.
function _recordStopCompletion() {
  if (!_prevPollTrack || _prevPollTrack.scrobbled || _prevPollTrack.isVideo) return;
  const dur = lastState.media.durationMs || 0;
  const view = lastState.media.viewOffsetMs || 0;
  if (dur <= 0 || view/dur < 0.70 || _playAlreadyCounted(_prevPollTrack.ratingKey)) return;
  skipTracker.recordPlay(_prevPollTrack);
  _markPlayCounted(_prevPollTrack.ratingKey);
  plexSync.syncRating(_prevPollTrack.ratingKey, cfg.PLEX_BASE, cfg.PLEX_TOKEN);
}

// Build an idle-state snapshot. Used in HTTP fail, parse-null, and exception
// branches. Honors active manual override even when idle.
function _idleState({ bass, energy, error }) {
  const timeBlockMode = blockModeForNow();
  let modeCurrent = timeBlockMode;
  let modeSource  = "timeblock";
  let manualExpiresAt = 0;
  if (_isManualActive()) {
    modeCurrent     = _manualMode.mode;
    modeSource      = "manual";
    manualExpiresAt = _manualMode.expiresAt;
  }
  const desired = trackDJ ? "" : playlistCtl.playlistKeyForMode(modeCurrent, cfg);
  return {
    appState:     "IDLE",
    owner:        _roomOwner,
    media:        _emptyMedia(),
    mode:         { current: modeCurrent, source: modeSource, manualExpiresAt },
    video:        { phase: (_videoStopSignal && (Date.now() - _videoStopSignal < 6000)) ? "stopped" : "none" },
    intelligence: { strikes: 0, softStrikes: 0, rating: 10, lastPlayPercent: null },
    plexamp:      { pausedByRsvpVideo: _plexampPausedByRsvp },
    music: {
      desiredPlaylist:       desired,
      lastCommandedPlaylist: _lastCommandedPlaylist,
      commandAligned:        !desired || desired === _lastCommandedPlaylist,
    },
    steering:     _steering.snapshot(),
    automation:   { ..._automation },
    features:     { bass, energy },
    updatedAt:    Date.now(),
    error:        error || "",
  };
}

// ── Plex poll ─────────────────────────────────────────────────────────────────
async function pollSessions() {
  if (_pollInFlight || _videoTransitionInFlight) return;
  _pollInFlight = true;

  const { bass, energy } = featuresNow();
  const now              = new Date();
  const timeBlockMode    = blockModeForNow();
  const musicBlend       = timeblocks.getMusicBlendState(now);
  _maybeResumeAutomationForBlend(musicBlend);

  try {
    await refreshPlexampIdentity();
    if (_videoTransitionInFlight) return;
    if (_radioReturn) {
      if (_radioReturn.kioskConfirmed) await _completeRadioReturn();
      if (_radioReturn) {
        lastState = _idleState({ bass, energy, error: _radioReturn.error });
        return;
      }
    }

    // -- Admin video mode override (Pi-local, sticky) --
    // While video mode is active, the SERVER owns video state. The only thing
    // that ends it is OUR Plexamp actually playing (the user started music).
    if (_videoMode.active) {
      if (_videoMode.autoProgram && _videoMode.adaptive) {
        _warmVideoCatalog();
        void _fillVideoQueue();
      }
      const directState = await _plexampStateDirect();
      if (!_radioTakeoverArmed) {
        if (directState === "paused" || directState === "stopped") {
          _radioTakeoverArmed = true;
          console.log("[video-mode] Radio takeover armed after confirmed Plexamp non-playing state");
        }
      } else if (directState === "playing") {
        await exitVideoMode("plexamp-override");
        // fall through to the normal parse so music/idle state is reflected
      }

      if (_videoMode.active) {
        lastState = await _videoModeState({ bass, energy });
        return;
      }
    }

    const pollGeneration = _videoHandoffToken;
    const url = `${cfg.PLEX_BASE}/status/sessions?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}`;
    const r   = await fetchWithTimeout(url, cfg.POLL_TIMEOUT_MS);
    if (_videoTransitionInFlight || pollGeneration !== _videoHandoffToken) return;

    if (!r.ok) {
      // A transient Plex error is not listening feedback.
      //
      // Also do NOT resume Plexamp here — a single hiccup while a video is
      // playing would dual-audio for ~2s until the next poll re-pauses.
      // Plexamp resume fires only in the parse-null branch (genuine stop).
      _currentVideoPath = "";
      _prevPollTrack    = null;
      lastState = _idleState({ bass, energy, error: `plex_http_${r.status}` });
      return;
    }

    const sessionsXml = await r.text();
    let t = parseSessions(sessionsXml);
    // A track exists but the local ID no longer matches; confirm the receiver
    // against /resources instead of adopting another device's PMS session.
    if (!t && /<Track\b/i.test(sessionsXml)) {
      const previousId = PLEXAMP_PI_ID;
      await refreshPlexampIdentity(true);
      if (PLEXAMP_PI_ID !== previousId) t = parseSessions(sessionsXml);
    }
    if (_videoTransitionInFlight || pollGeneration !== _videoHandoffToken) return;
    let queueId = trackDJ ? plexQueue.parseCurrentQueueContext(sessionsXml,PLEXAMP_PI_ID)?.queueId || "" : "";
    let confirmedStop = t?.playerState === "stopped";
    let plexampFallback = false;
    if (_videoTransitionInFlight || pollGeneration !== _videoHandoffToken) return;

    if (!t || (!t.title && !t.thumb && !t.artist && !t.album)) {
      t = null;
      const tl = await _plexampTimelineState();
      confirmedStop = tl.playerState === "stopped";
      queueId = tl.queueId || "";
      if (_videoTransitionInFlight || pollGeneration !== _videoHandoffToken) return;
      if (["playing", "paused"].includes(tl.playerState) && tl.ratingKey) {
        // Plexamp can have a live local queue before PMS publishes a session.
        // The recovery backoff also covers this transient mismatch.
        await refreshPlexampIdentity(true);
        if (_videoTransitionInFlight || pollGeneration !== _videoHandoffToken) return;
        const cached = _cachedTrackMeta?.ratingKey === tl.ratingKey ? _cachedTrackMeta : null;
        const meta = cached || await _fetchTrackMeta(tl.ratingKey);
        if (_videoTransitionInFlight || pollGeneration !== _videoHandoffToken) return;
        if (meta) {
          _cachedTrackMeta = meta;
          t = { ...meta, isVideo: false, playerState: tl.playerState,
            viewOffsetMs: tl.viewOffsetMs, durationMs: tl.durationMs || meta.duration || 0 };
          plexampFallback = true;
        } else {
          // An active receiver with missing metadata is not a stop.
          _prevPollTrack = null;
          lastState = _idleState({ bass, energy, error: "plexamp_metadata_unavailable" });
          return;
        }
      } else if (lastState.plexampFallback && tl.playerState !== "stopped") {
        // A receiver outage or buffering is not listening feedback.
        _prevPollTrack = null;
        lastState = _idleState({ bass, energy, error: "plexamp_state_unavailable" });
        return;
      }
    }

    if (!t || confirmedStop) {
      // Credit completed listening, but do not punish a stop or reset on a transient receiver outage.
      if (_videoTransitionInFlight || pollGeneration !== _videoHandoffToken) return;
      if (confirmedStop) { _recordStopCompletion(); trackDJ?.endSession(); }
      _steering.cancelPending();
      _currentVideoPath = "";
      _prevPollTrack    = null;
      if (_wasVideoMode) {
        _wasVideoMode = false;
        _bumpVideoHandoffToken();
      }
      // A failed resume keeps ownership persisted. Retry from every genuine
      // idle poll, including after a process restart, until Plexamp confirms
      // recovery instead of allowing permanent dead-air.
      if (_plexampPausedByRsvp) plexampResumeIfWePaused();
      // Clear any pending playlist switch — we don't autoplay from idle.
      // If the user stopped playback, intent is "stop". When they start
      // again later, the timeblock-cross detection re-evaluates and queues
      // a switch then if needed (since _lastBlockMode is preserved through
      // idle). See _lastBlockMode handling in the playing branch below.
      if (_pendingPlaylistSwitch) {
        console.log(`[playlist] dropping pending ${_pendingPlaylistSwitch.mode} switch — playback stopped (no autoplay)`);
        _pendingPlaylistSwitch = null;
        _firstStartAligned = false;
      }
      // First-start alignment is handled in the playing branch only.
      // Idle = stay idle. Plexamp is user-controlled; we never wake it up.
      // _firstStartAligned will get set on the first playing poll.
      lastState = _idleState({ bass, energy, error: "" });
      return;
    }

    // If the browser reported this video as unplayable, suppress it until
    // failed via POST /video-failed, treat the session as if it weren't
    // there. Plex may keep reporting the failed video for a few polls
    // before its session list updates; we don't want to flip back into
    // video mode and re-pause Plexamp during that window.
    if (t && t.isVideo && t.ratingKey && _suppressedVideoRatingKey === t.ratingKey) {
      // Behave like parse-null: clear video state, resume Plexamp once.
      // Never mark video playback as a music skip.
      _currentVideoPath = "";
      _prevPollTrack    = null;
      if (_wasVideoMode) {
        _wasVideoMode = false;
        _bumpVideoHandoffToken();
      }
      // A failed resume keeps ownership persisted. Retry from every genuine
      // idle poll, including after a process restart, until Plexamp confirms
      // recovery instead of allowing permanent dead-air.
      if (_plexampPausedByRsvp) plexampResumeIfWePaused();
      lastState = _idleState({ bass, energy, error: "video_suppressed" });
      return;
    }
    // If Plex moved on to a different ratingKey, the suppression is stale.
    if (_suppressedVideoRatingKey && t && t.ratingKey && t.ratingKey !== _suppressedVideoRatingKey) {
      _suppressedVideoRatingKey = "";
    }

    if (!t.isVideo && t.playerState === "playing" && _roomOwner !== "radio") {
      _roomOwner = "radio";
      _persistRuntimeState();
    }
    if (_roomOwner === "tv" && !t.isVideo) {
      lastState = _idleState({ bass, energy, error: "" });
      return;
    }

    const plexArt = buildPlexArtUrl(t.thumb);

    // ── Skip detection on track change ───────────────────────────────────────
    // Skip tracking only applies to audio tracks, not music videos.
    // Guard against zero progress (happens when lastState was just reset).
    if (_prevPollTrack && _prevPollTrack.ratingKey !== t.ratingKey) {
      let _wasSkip = false;
      let _wasCleanPlay = !_prevPollTrack.isVideo && _prevPollTrack.scrobbled &&
        lastState.media.durationMs > 0 && lastState.media.viewOffsetMs / lastState.media.durationMs >= 0.70;
      if (!_prevPollTrack.scrobbled && !_prevPollTrack.isVideo &&
          lastState.media.durationMs > 0 &&
           ["AUDIO_PLAYING","AUDIO_PAUSED"].includes(lastState.appState)) {
        const pct = lastState.media.viewOffsetMs / lastState.media.durationMs;
        // Same thresholds the skip-tracker uses: <40% = skip, >=70% = clean play.
        if (pct >= 0.70) {
          // Clean play → recordSkip routes to recordPlay (plays++, redeem strike).
          // Dedup against a media.scrobble webhook for the same track-end so the
          // play isn't counted (and a strike redeemed) twice.
          if (!_playAlreadyCounted(_prevPollTrack.ratingKey)) {
            skipTracker.recordSkip(_prevPollTrack, pct);
            plexSync.syncRating(_prevPollTrack.ratingKey, cfg.PLEX_BASE, cfg.PLEX_TOKEN);
            _markPlayCounted(_prevPollTrack.ratingKey);
          }
          _wasCleanPlay = true; // steering still sees the clean play even if deduped
        } else if (!(queueId && _prevPollTrack.queueId && queueId !== _prevPollTrack.queueId)) {
          // A hand-picked replacement queue is a new direction, not a rejected recommendation.
          skipTracker.recordSkip(_prevPollTrack, pct);
          plexSync.syncRating(_prevPollTrack.ratingKey, cfg.PLEX_BASE, cfg.PLEX_TOKEN);
          if (pct < 0.40) _wasSkip = true;
        }
      }
      // End-of-track is the boundary we wait on. Never fire a music playlist
      // command while RSVP TV owns playback: entering/changing a video clears
      // stale pending music work. When audio returns, schedule/blend logic below
      // recalculates from the current clock instead of replaying an old decision.
      if (t.isVideo) {
        if (_pendingPlaylistSwitch) {
          console.log(`[playlist] clearing pending music switch while video owns playback (${_pendingPlaylistSwitch.reason || "pending"})`);
          _pendingPlaylistSwitch = null;
        }
      } else {
        _flushPendingPlaylistSwitch("track-change");
      }

      // ── Lateral steering (the brain) ───────────────────────────────────────
      // Only steer audio (never video), only when following the schedule or a
      // manual mode. Skips walk laterally within the current mode; the boundary
      // reset (below) owns vertical moves.
      if (trackDJ && !t.isVideo && (_wasCleanPlay || _wasSkip)) trackDJ.feedback(_wasSkip,_prevPollTrack.ratingKey);
      if (!trackDJ && !t.isVideo && _automation.enabled && !musicBlend) {
        const steerMode = _isManualActive() ? _manualMode.mode : timeBlockMode;
        if (_wasCleanPlay) {
          _steering.onCleanPlay({ mode: steerMode, observedLaneKey: _prevPollTrack.commandedPlaylist || "" });
        } else if (_wasSkip) {
          _steering.onSkip(steerMode, _prevPollTrack.ratingKey, {
            canCommit: () => _canSteerMode(steerMode),
            observedLaneKey: _prevPollTrack.commandedPlaylist || "",
          }).then((nextLane) => {
            if (nextLane) _queueLaneSwitch(nextLane, `${steerMode} skip-steer`, steerMode);
          }).catch((e) => console.warn(`[steering] onSkip error: ${e.message}`));
        }
      }
    }

    // Update prev track — include isVideo so skip guard works correctly
    if (!_prevPollTrack || _prevPollTrack.ratingKey !== t.ratingKey) {
      _prevPollTrack = { ratingKey: t.ratingKey, title: t.title, artist: t.artist, scrobbled: false, isVideo: t.isVideo || false,
        commandedPlaylist: _lastCommandedPlaylist, queueId };
    } else if (queueId) _prevPollTrack.queueId = queueId;

    // ── Mode resolution ──────────────────────────────────────────────────────
    // Priority: manual > timeblock > seed.
    //
    // Manual override is server-owned (set via POST /mode/:mode) and auto-
    // expires at the next scheduled music-blend start. Once playlist switching is
    // configured, timeblock is canonical and seed is fallback only — its role
    // is to catch cases where the user hand-picked a non-RSVP playlist in
    // Plexamp (we can't command that, but we can still adjust lights).
    let resolvedMode, resolvedSource;
    let manualExpiresAt = 0;

    if (_isManualActive()) {
      resolvedMode    = _manualMode.mode;
      resolvedSource  = "manual";
      manualExpiresAt = _manualMode.expiresAt;
    } else if (t.isVideo) {
      // Videos live in a movie library — no music genre tags, follow timeblock.
      resolvedMode   = timeBlockMode;
      resolvedSource = "timeblock";
    } else {
      // Scheduled playlist selection follows the timeblock; a new-session
      // genre seed may label the current music state but never controls Hue.
      resolvedMode   = timeBlockMode;
      resolvedSource = "timeblock";

      // Maintain the session + detect a new-session seed on EVERY audio poll.
      // Record the first track's genre even when a scheduled playlist is
      // configured. Only media-session state is affected; Hue is independent.
      // A new genre seed requires a genuine new session after the idle gap.
      try {
        const seedMode = await session.checkSession(
          { ratingKey: t.ratingKey, title: t.title, artist: t.artist },
          cfg.PLEX_BASE, cfg.PLEX_TOKEN, blockModeForNow,
        );
        if (seedMode) {
          _seedMode = { mode: seedMode, expiresAt: timeblocks.getNextBoundaryMs(new Date()) };
          _persistRuntimeState();
          console.log(`[session] seed -> ${seedMode} (until next boundary)`);
          // Hue uses its own solar/club timer; never write colors on song change.
        }
      } catch (_) {}
    }

    // ── Boundary + weighted music handoff ───────────────────────────────────
    // Only applies when we're following the schedule. Music blends for 20
    // minutes centered on the boundary: 80/20, 60/40, 40/60, 20/80. The
    // currently playing track is never cut; the weighted choice becomes the
    // source for the next natural track change.
    if (!trackDJ && resolvedSource === "timeblock" && _automation.enabled && !t.isVideo) {
      // First-start alignment: outside a blend, align to the schedule at the
      // next natural track change. Inside a blend, the weighted policy owns the
      // next source decision instead of forcing either side.
      if (!_firstStartAligned) {
        _firstStartAligned = true;
        if (!musicBlend &&
            playlistCtl.playlistKeyForMode(timeBlockMode, cfg) &&
            _lastCommandedPlaylist !== playlistCtl.playlistKeyForMode(timeBlockMode, cfg)) {
          console.log(`[playlist] first-start alignment (playing) → ${timeBlockMode}`);
          _queuePlaylistSwitch(timeBlockMode, "first-start (playing)");
        }
      }

      // A schedule boundary still resets lateral steering to the incoming mode,
      // but during the post-boundary half of a blend it must NOT force 100% new
      // music yet. The weighted handoff owns that until +10 minutes.
      if (_lastBlockMode && _lastBlockMode !== timeBlockMode) {
        if (!musicBlend) {
          _queuePlaylistSwitch(timeBlockMode, `boundary cross from ${_lastBlockMode}`);
        }
        _steering.onBoundaryOrModeChange(timeBlockMode);
      }

      _syncWeightedMusicBlend(musicBlend, t.ratingKey);

      // Only update _lastBlockMode when music automation is actually in control.
      // Video intentionally leaves it stale so audio resume can reconcile any
      // boundary crossed while RSVP TV owned playback.
      _lastBlockMode = timeBlockMode;
    } else if (resolvedSource !== "timeblock" || !_automation.enabled) {
      if (_musicBlendSession) {
        // Manual control or stopped automation cancels an in-flight automatic
        // blend immediately; explicit user intent wins.
        if (_pendingPlaylistSwitch?.blendBoundaryMs === _musicBlendSession.boundaryMs) {
          _pendingPlaylistSwitch = null;
        }
        _musicBlendSession = null;
      }
    }

    if (_videoTransitionInFlight || _videoMode.active || _radioReturn || pollGeneration !== _videoHandoffToken) return;
    _currentVideoPath = t.isVideo ? (t.localFilePath || "") : "";

    // Plex video sessions are intentionally ignored by parseSessions().
    // Radio/TV ownership is controlled only by the server-owned admin TV mode
    // above, so there is no second PMS-driven pause/resume controller here.

    // For videos, Plex may not have proper artist/title metadata.
    // If artist === title (Plex using title as artist), parse from filename.
    let displayTitle  = t.title;
    let displayArtist = t.artist;
    if (t.isVideo && t.artist === t.title && t.localFilePath) {
      const parsed = _parseFilenameMetadata(t.localFilePath);
      if (parsed) {
        displayArtist = parsed.artist;
        displayTitle  = parsed.title;
      }
    }

    const isVideo  = !!t.isVideo;
    const appState = deriveAppState(t.playerState, isVideo);
    let videoPhase = "none";
    if (isVideo) videoPhase = t.playerState === "paused" ? "paused" : "playing";

    // Track last play percent for admin debugging.
    const lastPlayPercent = (!isVideo && t.durationMs > 0)
      ? Math.min(1, t.viewOffsetMs / t.durationMs)
      : null;

    const desiredPlaylist = trackDJ ? "" : playlistCtl.playlistKeyForMode(resolvedMode, cfg);

    // Session labels are independent of artwork-based Hue scenes.
    let lightsMode = resolvedMode, lightsSource = resolvedSource;
    if (!isVideo && !_isManualActive() && _isSeedActive()) {
      lightsMode   = _seedMode.mode;
      lightsSource = "seed";
    }

    lastState = {
      appState,
      owner:        _roomOwner,
      ...(plexampFallback ? { plexampFallback: true } : {}),
      media: {
        type:         isVideo ? "video" : "audio",
        playerState:  t.playerState,
        title:        displayTitle,
        artist:       displayArtist,
        album:        t.album,
        ratingKey:    t.ratingKey || "",
        artUrl:       plexArt ? `/art?url=${encodeURIComponent(plexArt)}` : "",
        mediaUrl:     isVideo && t.ratingKey ? `/media/${t.ratingKey}` : "",
        viewOffsetMs: t.viewOffsetMs,
        durationMs:   t.durationMs,
      },
      mode:         { current: lightsMode, source: lightsSource, manualExpiresAt },
      video:        { phase: videoPhase },
      intelligence: _computeIntelligence(t.ratingKey || "", lastPlayPercent),
      plexamp:      { pausedByRsvpVideo: _plexampPausedByRsvp },
      music: {
        desiredPlaylist,
        lastCommandedPlaylist: _lastCommandedPlaylist,
        commandAligned: !desiredPlaylist || desiredPlaylist === _lastCommandedPlaylist,
        blend: (!trackDJ && !isVideo && resolvedSource === "timeblock" && _automation.enabled && musicBlend) ? {
          fromMode: musicBlend.fromMode,
          toMode: musicBlend.toMode,
          oldPct: musicBlend.oldPct,
          newPct: musicBlend.newPct,
          stageIndex: musicBlend.stageIndex,
          boundaryMs: musicBlend.boundaryMs,
          sourceMode: _musicBlendSession?.sourceMode || "",
        } : null,
      },
      steering:     _steering.snapshot(),
      automation:   { ..._automation },
      features:     { bass, energy },
      updatedAt:    Date.now(),
      error:        "",
    };

  } catch {
    // A transient exception is not listening feedback; do not resume Plexamp.
    // Same reasoning as the HTTP fail branch above. Plexamp resume fires only
    // in the parse-null branch where Plex genuinely reports no active session.
    _currentVideoPath = "";
    _prevPollTrack    = null;
    lastState = _idleState({ bass, energy, error: "plex_poll_failed" });
  } finally {
    _pollInFlight = false;
    updateTrackDJ();
  }
}

// ── Routes ────────────────────────────────────────────────────────────────────
app.get("/runtime-config.js", (_req, res) => {
  res.type("application/javascript");
  res.setHeader("Cache-Control", "no-store");
  res.send(`window.RSVP_RUNTIME_CONFIG = ${JSON.stringify({
    bgDay: cfg.BG_DAY,
    bgNight: cfg.BG_NIGHT,
    pollMs: cfg.POLL_MS,
    pollTimeoutMs: Math.min(cfg.POLL_MS, cfg.POLL_TIMEOUT_MS),
  })};`);
});

app.use("/", express.static(cfg.PUBLIC_DIR));

// The server owns the solar clock. Browser/system time cannot drift into
// competing day/night schedules, and the phase is independent of music blocks.
app.get("/api/solar-state", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const now = new Date();
    const state = solarPhase.getSolarPhase(now, cfg.SOLAR_LATITUDE, cfg.SOLAR_LONGITUDE);
    if (!state.phase) return res.status(503).json({ error: "solar_phase_unavailable" });
    return res.json({
      phase: state.phase,
      sunrise: state.sunrise.toISOString(),
      dusk: state.dusk.toISOString(),
      nextTransition: state.nextTransition?.toISOString() || null,
    });
  } catch (err) {
    console.warn("[solar] Cannot calculate solar phase:", err.message);
    return res.status(503).json({ error: "solar_phase_unavailable" });
  }
});

// Read-only upcoming-song API. A Plex play queue is authoritative; an RSVP
// playlist and a shuffle setting do NOT prove which track is next.
const _upNextCache = { key: "", at: 0, result: null, pending: null };
const _queueUnavailable = (reason) => ({ available: false, tracks: [], reason });

async function _loadUpNext(currentKey) {
  if (!cfg.PLEX_TOKEN || !currentKey) return _queueUnavailable("not_playing");
  try {
    let context = null;
    // Prefer the Pi's actual queue: the PMS session can briefly report the old
    // playlist when a DJ queue is attached at the same track/position.
    if (PLEXAMP_PI_ID) {
      try {
        const localUrl = new URL("/player/timeline/poll", PLEXAMP_BASE);
        localUrl.searchParams.set("wait","0");
        localUrl.searchParams.set("commandID",String(Date.now()));
        localUrl.searchParams.set("X-Plex-Client-Identifier","rsvp-radio");
        localUrl.searchParams.set("X-Plex-Target-Client-Identifier",PLEXAMP_PI_ID);
        const localResponse=await fetchPlexamp(localUrl.toString(),1800);
        if (localResponse.ok) {
          const xml=await localResponse.text();
          const timeline=plexQueue.parseMusicTimeline(xml);
          if (timeline?.ratingKey && timeline.ratingKey!==currentKey) return _queueUnavailable("current_track_changed");
          context=plexQueue.parseTimelineQueueContext(xml);
        }
      } catch (_) { /* local timeline unavailable */ }
    }
    if (!context) {
      const sessionUrl=new URL("/status/sessions",cfg.PLEX_BASE);
      sessionUrl.searchParams.set("X-Plex-Token",cfg.PLEX_TOKEN);
      const sessionResponse=await fetchWithTimeout(sessionUrl.toString(),3000);
      if (!sessionResponse.ok) return _queueUnavailable("plex_sessions_unavailable");
      context=plexQueue.parseCurrentQueueContext(await sessionResponse.text(),PLEXAMP_PI_ID);
    }
    if (!context || context.ratingKey !== currentKey) {
      return _queueUnavailable("play_queue_not_reported");
    }
    const url = new URL("/playQueues/" + context.queueId, cfg.PLEX_BASE);
    url.searchParams.set("X-Plex-Token", cfg.PLEX_TOKEN);
    url.searchParams.set("window", "8");
    if (context.itemId) url.searchParams.set("center", context.itemId);
    const response = await fetchWithTimeout(url.toString(), 3000, { headers: { Accept: "application/json" } });
    if (!response.ok) return _queueUnavailable("play_queue_unavailable");
    const parsed = plexQueue.parseUpcomingQueue(await response.json(), context, 5);
    if (!parsed.available) return parsed;
    return {
      available: true,
      reason: "",
      tracks: parsed.tracks.map(track => {
        const original = buildPlexArtUrl(track.thumb);
        return {
          ratingKey: track.ratingKey,
          title: track.title,
          artist: track.artist,
          album: track.album,
          artUrl: original ? "/art?url=" + encodeURIComponent(original) : "",
        };
      }),
    };
  } catch (err) {
    console.warn("[up-next] Read-only queue lookup unavailable:", err.message);
    return _queueUnavailable("play_queue_unavailable");
  }
}

let _videoUpNextCache = { revision: 0, ready: false, artRevision: 0, tracks: [], checkedAt: 0 };
function _videoUpNext() {
  const ready = trackDJ?.status()?.catalog === "ready";
  const artRevision = (trackDJ?.albumRevision() || 0) + ":" + _externalVideoMetadata.revision();
  if (_videoUpNextCache.revision === _videoQueueRevision && _videoUpNextCache.ready === ready && _videoUpNextCache.artRevision === artRevision &&
      (_videoUpNextCache.tracks.every(t => t.artUrl) || Date.now()-_videoUpNextCache.checkedAt < 2000))
    return { available: true, reason: "", tracks: _videoUpNextCache.tracks };
  const tracks = _videoMode.clips.slice(_videoMode.index+1,_videoMode.index+1+VIDEO_UP_NEXT).map(clip => {
    const labels = _videoLabels(clip.fileName,clip.title);
    const album = _videoPresentation(labels,clip.fileName);
    return { ratingKey: String(clip.ratingKey), title: album?.title || labels.title, artist: album?.artist || labels.artist,
      album: album?.album || "", artUrl: album?.artUrl || "",
      source: clip.manual ? "manual" : "dj" };
  });
  _videoUpNextCache = { revision: _videoQueueRevision, ready, artRevision, tracks, checkedAt: Date.now() };
  return { available: true, reason: "", tracks };
}

app.get("/api/up-next", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (_roomOwner === "tv" && _videoMode.active) return res.json(_videoUpNext());
  await refreshPlexampIdentity();
  if (lastState.media?.type !== "audio" ||
      !["playing", "paused"].includes(lastState.media?.playerState)) {
    return res.json(_queueUnavailable("not_playing"));
  }
  const key = String(lastState.media.ratingKey || "");
  if (_upNextCache.key !== key) {
    _upNextCache.key = key;
    _upNextCache.result = null;
    _upNextCache.at = 0;
    _upNextCache.pending = null;
  }
  if (_upNextCache.result && Date.now() - _upNextCache.at < 12000) return res.json(_upNextCache.result);
  const pending = _upNextCache.pending || _loadUpNext(key);
  _upNextCache.pending = pending;
  const result = await pending;
  if (_upNextCache.key === key && _upNextCache.pending === pending) {
    _upNextCache.result = result;
    _upNextCache.at = Date.now();
    _upNextCache.pending = null;
  }
  return res.json(result);
});

const _weatherCache = { at: 0, result: null, pending: null };
const _conditions = {
  0: "Clear", 1: "Mostly Clear", 2: "Partly Cloudy", 3: "Cloudy",
  45: "Fog", 48: "Fog", 51: "Drizzle", 53: "Drizzle", 55: "Drizzle",
  56: "Freezing Drizzle", 57: "Freezing Drizzle", 61: "Rain",
  63: "Rain", 65: "Heavy Rain", 66: "Freezing Rain", 67: "Freezing Rain",
  71: "Snow", 73: "Snow", 75: "Heavy Snow", 77: "Snow",
  80: "Rain Showers", 81: "Rain Showers", 82: "Heavy Showers",
  85: "Snow Showers", 86: "Snow Showers", 95: "Thunderstorm",
  96: "Thunderstorm", 99: "Thunderstorm",
};
async function _loadWeather() {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(cfg.SOLAR_LATITUDE));
  url.searchParams.set("longitude", String(cfg.SOLAR_LONGITUDE));
  url.searchParams.set("current", "temperature_2m,weather_code");
  url.searchParams.set("temperature_unit", "fahrenheit");
  url.searchParams.set("timezone", "America/Kentucky/Louisville");
  const response = await fetchWithTimeout(url.toString(), 4000);
  if (!response.ok) throw new Error("weather HTTP " + response.status);
  const json = await response.json();
  const temp = json?.current?.temperature_2m;
  const code = Number(json?.current?.weather_code);
  if (!Number.isFinite(temp) || !Number.isInteger(code)) throw new Error("weather data incomplete");
  return { available: true, temperatureF: temp, description: _conditions[code] || "Conditions unavailable" };
}
app.get("/api/weather", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (_weatherCache.result && Date.now() - _weatherCache.at < 10 * 60 * 1000) {
    return res.json(_weatherCache.result);
  }
  if (!_weatherCache.pending) _weatherCache.pending = _loadWeather().catch(err => {
    console.warn("[weather] Update unavailable:", err.message);
    return { available: false };
  });
  const result = await _weatherCache.pending;
  _weatherCache.pending = null;
  if (result.available) {
    _weatherCache.result = result;
    _weatherCache.at = Date.now();
  }
  res.json(result);
});

app.get("/state",  (_req, res) => {
  // Include config health so admin can surface critical configuration errors.
  // (empty PLEX_TOKEN is the big one — silently breaks everything).
  res.json({
    ...(_radioReturn || (_roomOwner === "tv" && !_videoMode.active) ? _idleState({ ...featuresNow(), error: _radioReturn?.error || "" }) : lastState),
    owner: _roomOwner,
    radioReturn: _radioReturn ? { id: _radioReturn.id, kioskConfirmed: _radioReturn.kioskConfirmed, error: _radioReturn.error } : null,
    // Handoff ownership changes can occur between poll snapshots (for example,
    // an aborted Radio -> TV takeover). Always expose the live ownership flag
    // so Admin never shows a stale "paused by RSVP" state.
    plexamp: {
      ...(lastState.plexamp || {}),
      pausedByRsvpVideo: _plexampPausedByRsvp,
    },
    trackDJ: trackDJ?.status(),
    configHealth: {
      plexTokenSet: !!cfg.PLEX_TOKEN,
      lightsUrl:    cfg.LIGHTS_URL,
      mediaDir:     cfg.MEDIA_DIR,
      // Playlist wiring visibility — lets admin show which blocks are actually
      // configured vs silently observer-only. These are the keys that, when
      // empty, mean the music-switching layer does nothing for that block.
      playlists: {
        lofi: !!cfg.PLAYLIST_LOFI,
        lounge: !!cfg.PLAYLIST_LOUNGE,
        rap:  !!cfg.PLAYLIST_RAP,
        rnb:  !!cfg.PLAYLIST_RNB,
      },
      playlistAvailability: _playlistAvailability,
      steeringLanes: _steering.snapshot().lanesPerMode,
      ai: {
        model: cfg.ANTHROPIC_MODEL,
        configured: !!cfg.ANTHROPIC_API_KEY,
        migrated: cfg.ANTHROPIC_MODEL_MIGRATED,
      },
      analyzer: featureHealth(),
      hue: {
        reachable: _lightsLastResultOk,
        enabled: _lightsEnabled,
        scene: _lightsScene,
        manualScene: _isManualLightsActive() ? _manualLights.mode : "",
        manualExpiresAt: 0,
        externalHueHold: _externalHueHold,
        lastAttemptAt: _lightsLastAttemptAt,
        lastOkAt: _lightsLastOkAt,
        error: _lightsLastError,
      },
    },
  });
});

app.get("/health", (_req, res) => {
  const staleMs = Date.now() - (lastState.updatedAt || 0);
  const assets = assetHealth();
  const ok = !lastState.error && staleMs <= cfg.HEALTH_STALE_MS && assets.ok;
  const analyzer = featureHealth();
  res.json({
    ok,
    mode: lastState.mode.current,
    updatedAt: lastState.updatedAt,
    staleMs,
    error: lastState.error || "",
    assetsOk: assets.ok,
    assetsMissing: assets.missing,
    analyzer,
    degraded: _lightsLastResultOk === false || !analyzer.fresh,
    hue: {
      reachable: _lightsLastResultOk,
      enabled: _lightsEnabled,
      scene: _lightsScene,
      externalHueHold: _externalHueHold,
      lastAttemptAt: _lightsLastAttemptAt,
      lastOkAt: _lightsLastOkAt,
      error: _lightsLastError,
    },
  });
});

// Audio features remain available for the RSVP status/dashboard but never
// control Hue. Lighting is a standalone artwork-matched ambient experience.
app.post("/features", (req, res) => {
  // The analyzer is a local Pi service. Keeping this endpoint loopback-only
  // prevents arbitrary LAN clients from driving the reactive Hue channel.
  if (!localOnlyRequest(req)) return res.status(403).json({ ok: false, error: "local_only" });

  const bass = clamp01(req.body?.bass ?? 0);
  const energy = clamp01(req.body?.energy ?? 0);
  const now = Date.now();
  lastFeatures = { bass, energy, updatedAt: now };

  res.json({ ok: true });
});

// ── Browser telemetry ────────────────────────────────────────────────────────
// The kiosk browser fires a small POST here on every notable event in the
// video player so the trail shows up in journalctl alongside the server logs.
// Without this, `[bg]` console messages from the browser never make it off
// the kiosk and intermittent video failures are impossible to debug remotely.
//
// Body shape (all optional except event):
//   { event: "ended" | "error" | "stalled" | "waiting" | ... ,
//     mediaUrl: string,
//     ratingKey: string,
//     currentTime: number,
//     duration:    number,
//     readyState:  number,
//     networkState: number,
//     errorCode:   number,
//     errorMsg:    string }
//
// Kiosk-only telemetry. Body capped by the global JSON limit.
app.post("/api/log", async (req, res) => {
  if (!localOnlyRequest(req)) return res.status(403).json({ ok: false, error: "local_only" });
  const b = req.body || {};
  const event = String(b.event || "").slice(0, 32);
  if (!event) return res.status(400).json({ ok: false, error: "missing_event" });
  // Auto-advance: the kiosk fires "ended" when a clip finishes. While admin
  // video mode is active, that is our cue to move to the next clip (loops).
  if (event === "ended" && _videoMode.active) {
    if (videoEvent.eventMatchesActiveVideo(b, _videoMode)) {
      await advanceVideoMode({ skipped: false });
    } else {
      console.warn("[browser] ignored stale/unidentified ended event");
    }
  }
  const parts = [`event=${event}`];
  if (b.mediaUrl)            parts.push(`url=${String(b.mediaUrl).slice(0, 200)}`);
  if (b.ratingKey)           parts.push(`ratingKey=${String(b.ratingKey).slice(0, 32)}`);
  if (Number.isFinite(b.currentTime))  parts.push(`t=${b.currentTime.toFixed(1)}`);
  if (Number.isFinite(b.duration))     parts.push(`dur=${b.duration.toFixed(1)}`);
  if (Number.isFinite(b.readyState))   parts.push(`ready=${b.readyState}`);
  if (Number.isFinite(b.networkState)) parts.push(`net=${b.networkState}`);
  if (Number.isFinite(b.errorCode))    parts.push(`errCode=${b.errorCode}`);
  if (b.errorMsg)            parts.push(`errMsg="${String(b.errorMsg).slice(0, 200)}"`);
  console.log(`[browser] ${parts.join(" ")}`);
  res.json({ ok: true });
});

// ── Admin dashboard ───────────────────────────────────────────────────────────
// Trusted-LAN control surface. Browser mutations are same-origin protected;
// direct LAN clients remain usable without a separate admin login. Do not
// expose port 3000 to the public internet.

const SKIP_DATA_PATH = process.env.SKIP_DATA_PATH || path.join(__dirname, "data", "skip-data.json");

app.get("/admin", (_req, res) => {
  res.sendFile(path.join(cfg.PUBLIC_DIR, "admin.html"));
});

app.get("/admin/skip-data", (_req, res) => {
  try {
    if (!fs.existsSync(SKIP_DATA_PATH)) return res.json({ tracks: [] });
    const raw = JSON.parse(fs.readFileSync(SKIP_DATA_PATH, "utf8"));
    const tracks = Object.values(raw).map((entry) => ({
      ratingKey:   entry.ratingKey,
      title:       entry.title,
      artist:      entry.artist,
      strikes:     entry.strikes || 0,
      softStrikes: entry.softStrikes || 0,
      plays:       entry.plays || 0,
      rating:      plexSync.starsForStrikes(entry.strikes || 0, entry.softStrikes || 0),
      lastTs:      Array.isArray(entry.history) && entry.history.length
        ? entry.history[entry.history.length - 1].ts
        : 0,
    })).sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
    res.json({ tracks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Top songs endpoint — returns two lists: most played + most struck.
// Used by the admin dashboard's "Top 10" cards.
app.get("/admin/top-songs", (_req, res) => {
  try {
    if (!fs.existsSync(SKIP_DATA_PATH)) return res.json({ topPlayed: [], topStruck: [] });
    const raw = JSON.parse(fs.readFileSync(SKIP_DATA_PATH, "utf8"));
    const all = Object.values(raw).map((entry) => ({
      ratingKey: entry.ratingKey,
      title:     entry.title,
      artist:    entry.artist,
      plays:     entry.plays || 0,
      strikes:   entry.strikes || 0,
      softStrikes: entry.softStrikes || 0,
    }));
    const topPlayed = all
      .filter((t) => t.plays > 0)
      .sort((a, b) => b.plays - a.plays)
      .slice(0, 10);
    const topStruck = all
      .filter((t) => t.strikes > 0 || t.softStrikes > 0)
      .sort((a, b) => {
        // Sort by full strikes first, then soft strikes as tiebreaker.
        if (b.strikes !== a.strikes) return b.strikes - a.strikes;
        return b.softStrikes - a.softStrikes;
      })
      .slice(0, 10);
    res.json({ topPlayed, topStruck });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/admin/sync-ratings", async (req, res) => {
  // LAN-accessible by design so trusted devices can control the system.
  // already see and trigger lights via /admin/lights/*. Symmetric with that.
  // Do NOT expose port 3000 to the internet.
  try {
    await plexSync.syncAll(cfg.PLEX_BASE, cfg.PLEX_TOKEN);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/admin/plexamp/pause", async (req, res) => {
  if (_radioReturn) return res.status(409).json({ ok: false, error: "handoff_in_progress" });
  // LAN-accessible by design for trusted local control devices.
  try {
    await plexampPauseIfPlaying();
    res.json({ ok: true, pausedByRsvp: _plexampPausedByRsvp });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// -- Admin: local video mode (Pi-local, admin-triggered) --
app.get("/remote", (_req, res) => res.redirect("/remote.html"));

app.get("/admin/video/items/:playlistKey", async (req, res) => {
  const key = req.params.playlistKey;
  if (!/^\d+$/.test(key)) return res.status(400).json({ ok: false, error: "invalid_playlist_key" });
  const playlists = await fetchVideoPlaylists();
  if (!playlists.some(p => p.ratingKey === key)) return res.status(404).json({ ok: false, error: "video_playlist_not_found" });
  res.json({ ok: true, clips: await fetchVideoPlaylistItems(key) });
});

app.get("/admin/video/queue", (req, res) => {
  res.json({
    ok: true, revision: _videoQueueRevision, artRevision: (trackDJ?.albumRevision() || 0) + ":" + _externalVideoMetadata.revision(), owner: _roomOwner,
    active: _videoMode.active, paused: _videoMode.paused, transitioning: !!(_radioReturn || _videoTransitionInFlight),
    playlistKey: _videoMode.playlistKey, title: _videoMode.playlistTitle,
    index: _videoMode.index, repeat: _videoMode.repeat, shuffle: _videoMode.shuffle, adaptive: _videoMode.adaptive, autoProgram: _videoMode.autoProgram,
    daypart: videoProgramming.daypartForDate().label, manualUntil: _videoMode.manualUntil || 0,
    neighborhood: videoProgramming.neighborhoodForTitle(_videoMode.playlistTitle)?.name || "",
    positionMs: _videoSeek?.positionMs ?? (_videoMode.positionMs || 0),
    durationMs: _videoMode.durationMs || _videoMeta?.duration || 0,
    playbackId: videoEvent.activePlaybackId(_videoMode),
    progressFresh: Date.now() - _videoProgressAt < 8000,
    ...(String(req.query.revision) === String(_videoQueueRevision) ? {} : { clips: _videoMode.clips }),
  });
});

// Start an appropriately programmed neighborhood without imposing clock-based interruptions.
app.post("/admin/video/dj", async (_req, res) => {
  const playlists = await fetchVideoPlaylists();
  const chosen = videoProgramming.chooseVideoPlaylist(playlists);
  if (!chosen) return res.status(404).json({ ok: false, error: "no_curated_video_neighborhoods" });
  const result = await enterVideoMode(chosen.ratingKey, { autoProgram: true, adaptiveDefaults: true });
  if (!result.ok) return res.status(409).json({ ok: false, error: result.reason });
  res.json(result);
});

app.post("/admin/video/queue", async (req, res) => {
  const body = req.body || {};
  const reject = (status, error) => res.status(status).json({ ok: false, error });
  const valid = () => body.revision === _videoQueueRevision && !_videoTransitionInFlight && !_videoAdvanceInFlight && !_radioReturn;
  if (!valid()) return reject(409, "queue_changed_or_busy");
  const clips = _videoMode.clips;
  const index = body.index;
  const upcoming = i => Number.isInteger(i) && i > _videoMode.index && i < clips.length;
  switch (body.action) {
    case "play":
      if (!Number.isInteger(index) || index < 0 || index >= clips.length) return reject(400, "invalid_clip");
      if (!_videoMode.active) {
        const result = await enterVideoMode(_videoMode.playlistKey, { resumeQueue: true, selectedIndex: index });
        if (!result.ok) return reject(409, result.reason);
      } else { _videoSkipPressure.count = 0; _selectVideoIndex(index); }
      return res.json({ ok: true });
    case "remove":
      if (!upcoming(index)) return reject(400, "not_upcoming");
      if (_videoMode.autoProgram) _videoPlanOmit.add(String(clips[index].ratingKey));
      clips.splice(index, 1);
      break;
    case "move":
      if (!upcoming(index) || !upcoming(body.to)) return reject(400, "not_upcoming");
      const [moved] = clips.splice(index, 1);
      clips.splice(body.to, 0, { ...moved, manual: true });
      _discardVideoAutoFuture();
      break;
    case "next":
    case "add": {
      if (!clips.length) return reject(400, "start_a_playlist_first");
      if (clips.length >= 5000) return reject(400, "queue_full");
      const key = String(body.playlistKey || "");
      const ratingKey = String(body.ratingKey || "");
      if (!/^\d+$/.test(key) || !/^\d+$/.test(ratingKey)) return reject(400, "invalid_clip");
      const playlists = await fetchVideoPlaylists();
      if (!playlists.some(p => p.ratingKey === key)) return reject(404, "video_playlist_not_found");
      const list = playlists.find(p => p.ratingKey === key);
      const clip = _rememberVideoPlaylist(list, await fetchVideoPlaylistItems(key)).find(c => c.ratingKey === ratingKey);
      if (!clip) return reject(404, "video_not_found");
      if (!valid()) return reject(409, "queue_changed_or_busy");
      _discardVideoAutoFuture();
      clips.splice(body.action === "next" ? _videoMode.index + 1 : clips.length, 0, { ...clip, manual: true });
      break;
    }
    case "settings": {
      if (!["all", "one", "off"].includes(body.repeat) || typeof body.shuffle !== "boolean" || typeof body.adaptive !== "boolean") return reject(400, "invalid_settings");
      const enableShuffle = body.shuffle && !_videoMode.shuffle;
      _videoMode.repeat = body.repeat;
      _videoMode.shuffle = body.shuffle;
      _videoMode.adaptive = body.adaptive;
      if (enableShuffle) _shuffleVideoUpcoming();
      break;
    }
    default: return reject(400, "invalid_action");
  }
  _videoQueueRevision++;
  _persistRuntimeState();
  res.json({ ok: true, revision: _videoQueueRevision });
});

app.post("/admin/video/seek", (req, res) => {
  const { playbackId, positionMs } = req.body || {};
  if (!_videoMode.active || playbackId !== videoEvent.activePlaybackId(_videoMode) || _videoTransitionInFlight) return res.status(409).json({ ok: false, error: "playback_changed" });
  const duration = _videoMode.durationMs || _videoMeta?.duration || 0;
  if (!Number.isFinite(positionMs) || positionMs < 0 || !duration || positionMs > duration) return res.status(400).json({ ok: false, error: "invalid_position" });
  _videoSeekSequence = videoEvent.nextVideoStart(_videoSeekSequence);
  _videoSeek = { id: String(_videoSeekSequence), positionMs };
  res.json({ ok: true });
});

app.post("/api/video-progress", (req, res) => {
  if (!localOnlyRequest(req)) return res.status(403).json({ ok: false, error: "local_only" });
  const body = req.body || {};
  if (!videoEvent.eventMatchesActiveVideo(body, _videoMode)) return res.json({ ok: true, ignored: true });
  if (!Number.isFinite(body.positionMs) || !Number.isFinite(body.durationMs) ||
      body.positionMs < 0 || body.durationMs <= 0 || body.positionMs > body.durationMs + 1000) return res.status(400).json({ ok: false, error: "invalid_progress" });
  if (_videoSeek && body.seekId !== _videoSeek.id) return res.json({ ok: true, ignored: true });
  const sought = !!_videoSeek;
  _videoSeek = null;
  _videoMode.positionMs = Math.min(body.positionMs, body.durationMs);
  _videoMode.durationMs = body.durationMs;
  _videoProgressAt = Date.now();
  if (sought) _persistRuntimeState();
  res.json({ ok: true });
});

app.get("/admin/video-playlists", async (_req, res) => {
  const playlists = await fetchVideoPlaylists();
  res.json({
    ok: true,
    playlists,    active: _videoMode.active ? {
      playlistKey: _videoMode.playlistKey,
      title:       _videoMode.playlistTitle,
      index:       _videoMode.index,
      total:       _videoMode.clips.length,
      mode:        _videoMode.mode,
      paused:      !!_videoMode.paused,
      manualUntil: Number(_videoMode.manualUntil) || 0,
    } : null,
  });
});

app.post("/admin/video/play/:playlistKey", async (req, res) => {
  const key = String(req.params.playlistKey || "");
  if (!/^\d+$/.test(key)) return res.status(400).json({ ok: false, error: "invalid_playlist_key" });
  const ratingKey = String(req.body?.ratingKey || "");
  const adaptiveDefaults = req.body?.autoProgram === true;
  const r = await enterVideoMode(key, { ratingKey, autoProgram: adaptiveDefaults || !!ratingKey, adaptiveDefaults, manualSelection: true });
  if (!r.ok) return res.status(400).json({ ok: false, error: r.reason });
  try { await pollSessions(); } catch (_) {}
  res.json({ ok: true, title: r.title, clips: r.clips, mode: r.mode, manualUntil: r.manualUntil });
});

app.post("/admin/video/radio", async (_req, res) => {
  const handoff = _requestRadioReturn();
  if (!handoff) return res.status(409).json({ ok: false, error: "tv_not_active_or_handoff_busy" });
  res.status(202).json({ ok: true, pending: true, handoffId: handoff.id });
});

app.post("/api/radio-ready", (req, res) => {
  if (!localOnlyRequest(req)) return res.status(403).json({ ok: false, error: "local_only" });
  if (!_radioReturn || String(req.body?.handoffId || "") !== _radioReturn.id) {
    return res.json({ ok: true, ignored: true });
  }
  _radioReturn.kioskConfirmed = true;
  _persistRuntimeState();
  pollSessions().catch(() => {});
  res.json({ ok: true });
});

app.post("/admin/video/stop", async (_req, res) => {
  if (_radioReturn) {
    _radioReturn = null;
    _roomOwner = "tv";
    _bumpVideoHandoffToken();
    _setPlexampPausedByRsvp(false);
    lastState = _idleState({ ...featuresNow(), error: "" });
  }
  await exitVideoMode("admin-stop");
  if (_roomOwner === "tv") lastState = _idleState({ ...featuresNow(), error: "" });
  try { await pollSessions(); } catch (_) {}
  res.json({ ok: true });
});

app.post("/admin/video/next", async (_req, res) => {
  if (_videoAdvanceInFlight || _videoTransitionInFlight) return res.status(409).json({ ok: false, error: "video_busy" });
  if (!_videoMode.active) return res.status(400).json({ ok: false, error: "video_not_active" });
  await advanceVideoMode({ skipped: true });
  try { await pollSessions(); } catch (_) {}
  const clip = _videoMode.clips[_videoMode.index] || {};
  res.json({ ok: true, index: _videoMode.index, total: _videoMode.clips.length, title: clip.title || "", paused: !!_videoMode.paused });
});

app.post("/admin/video/prev", async (_req, res) => {
  if (_videoAdvanceInFlight || _videoTransitionInFlight) return res.status(409).json({ ok: false, error: "video_busy" });
  if (!_videoMode.active) return res.status(400).json({ ok: false, error: "video_not_active" });
  prevVideoMode();
  try { await pollSessions(); } catch (_) {}
  const clip = _videoMode.clips[_videoMode.index] || {};
  res.json({ ok: true, index: _videoMode.index, total: _videoMode.clips.length, title: clip.title || "", paused: !!_videoMode.paused });
});

app.post("/admin/video/pause", async (_req, res) => {
  if (!setVideoPaused(true)) return res.status(400).json({ ok: false, error: "video_not_active" });
  try { await pollSessions(); } catch (_) {}
  res.json({ ok: true, paused: true, index: _videoMode.index, total: _videoMode.clips.length });
});

app.post("/admin/video/resume", async (_req, res) => {
  if (!_videoMode.active && _videoMode.clips.length) {
    const result = await enterVideoMode(_videoMode.playlistKey, { resumeQueue: true });
    if (!result.ok) return res.status(409).json({ ok: false, error: result.reason });
  } else if (!setVideoPaused(false)) return res.status(400).json({ ok: false, error: "video_not_active" });
  try { await pollSessions(); } catch (_) {}
  res.json({ ok: true, paused: false, index: _videoMode.index, total: _videoMode.clips.length });
});

app.post("/admin/plexamp/resume", async (req, res) => {
  // LAN-accessible by design for trusted local control devices.
  if (_videoMode.active || _radioReturn) {
    const handoff = _requestRadioReturn();
    if (!handoff) return res.status(409).json({ ok: false, error: "handoff_busy" });
    return res.status(202).json({ ok: true, pending: true, handoffId: handoff.id });
  }
  try {
    await plexampResumeIfWePaused();
    res.json({ ok: true, pausedByRsvp: _plexampPausedByRsvp });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/admin/automation/stop", async (_req, res) => {
  _stopAutomation();
  res.json({ ok:true, automation:{..._automation} });
});
app.post("/admin/automation/start", async (_req, res) => {
  _startAutomation();
  // Reconcile the independent lighting collection without changing its
  // persistent manual club scene.
  await _syncScheduledLights().catch((err) =>
    console.warn("[lights] automation-start sync failed:", err.message),
  );
  pollSessions().catch(() => {});
  res.json({ ok:true, automation:{..._automation} });
});

// ── Manual mode override ────────────────────────────────────────────────────
// POST /mode/clear  → clears the override. Returns to timeblock-driven mode and
//                     queues a playlist switch (waits for end of current track).
// POST /mode/:mode  → sets manual override. Auto-expires when the next scheduled
//                     20-minute handoff begins. Triggers an IMMEDIATE playlist switch if a
//                     playlist is configured for that mode (user explicit intent).
//
// Order matters: /mode/clear must register BEFORE /mode/:mode so the literal
// path doesn't get caught by the param matcher (which would reject "clear" as
// an invalid mode).

const _VALID_MODES = new Set(["lofi", "lounge", "rap", "rnb"]);

app.post("/mode/clear", async (_req, res) => {
  _clearManualMode();
  const scheduledMode = blockModeForNow();
  const blend = timeblocks.getMusicBlendState(new Date());
  _steering.onBoundaryOrModeChange(scheduledMode);

  if (_roomOwner === "tv") {
    _pendingPlaylistSwitch = null;
  } else if (!trackDJ) {
    if (blend) {
      // Explicitly clearing manual mode during a handoff rejoins the weighted
      // blend instead of forcing 100% of either side.
      _syncWeightedMusicBlend(blend, lastState.media?.ratingKey || "manual-clear");
    } else {
      _queuePlaylistSwitch(scheduledMode, "manual override cleared");
    }
  }

  await _syncScheduledLights().catch((err) =>
    console.warn("[lights] scheduled scene reconcile failed:", err.message),
  );
  pollSessions().catch(() => {});
  res.json({ ok: true });
});

app.post("/mode/:mode", async (req, res) => {
  // LAN-accessible by design for trusted local control devices. Lets admin from a Mac/phone set manual mode.
  const requestedMode = String(req.params.mode || "").toLowerCase();
  const mode = requestedMode === "wrap" ? "lounge" : requestedMode;
  if (!_VALID_MODES.has(mode)) return res.status(400).json({ ok: false, error: "invalid_mode" });
  _setManualMode(mode);
  _steering.onBoundaryOrModeChange(mode);
  // Poll before firing the switch so lastState reflects current
  // Plexamp playback. Without this, a manual-mode tap right after server
  // restart would no-op (lastState is still IDLE) and require a second tap.
  // Correlate browser completion to the active clip before mutating TV state.
  try { await pollSessions(); } catch (_) {}
  // Manual block selection acts on whichever medium owns playback. It never
  // changes Radio <-> TV ownership by itself.
  if (_roomOwner === "tv") {
    if (_videoMode.active) {
      const moved = await _switchVideoToMode(mode);
      if (!moved) console.warn(`[video-mode] no video lane configured for ${mode}`);
    }
  } else if (!trackDJ) {
    _fireImmediatePlaylistSwitch(mode, "manual override");
  }
  res.json({
    ok: true,
    mode,
    expiresAt: _manualMode ? _manualMode.expiresAt : 0,
  });
});

app.post("/admin/force-timeblock-sync", async (_req, res) => {
  // Explicit operator recovery: align the CURRENT media owner to the hard
  // timeblock immediately. This intentionally bypasses blend weighting.
  try { await pollSessions(); } catch (_) {}
  const mode = blockModeForNow();

  if (_roomOwner === "tv") {
    _pendingPlaylistSwitch = null;
    let moved = false;
    if (_videoMode.active) moved = await _switchVideoToMode(mode);
    return res.json({ ok: true, mode, owner: "tv", moved });
  }

  if (!trackDJ) _fireImmediatePlaylistSwitch(mode, "admin force-sync");
  res.json({ ok: true, mode, owner: "radio" });
});

// ── Admin lights proxy ───────────────────────────────────────────────────────
// Browser controls always call this server, which is the single authority for
// light state. The server then forwards whitelisted commands to the loopback
// Hue adapter. This avoids a second browser-side scheduler and also lets admin
// controls work consistently from the Pi or another device on the LAN.
//
// Hue adapter supports explicit on/off, legacy modes, Auto ambient color,
// and reactive brightness. Music programming does not select Hue scenes.

let _lightsEnabled = _persistedRuntime.lightsEnabled !== false;
let _externalHueHold = _persistedRuntime.externalHueHold === true;
let _lightsScene = _persistedRuntime.lightsScene || _manualLights?.mode || "ambient";
let _lightsLastResultOk = null;
let _lightsLastAttemptAt = 0;
let _lightsLastOkAt = 0;
let _lightsLastError = "";

async function _readHuePower() {
  const r = await fetchWithTimeout(`${cfg.LIGHTS_URL}/power`, 3000);
  if (!r.ok) return { ok: false, status: r.status };
  const state = await r.json();
  if (!state.ok || typeof state.on !== "boolean")
    return { ok: false, status: 502 };

  // Physical OFF is the only automatic lighting hold.
  // External color changes never suspend the selected RSVP mode.
  const shouldHold = !state.on;

  // A power cycle invalidates the previous color command.
  // Reapply the selected AUTO or club-room color when power returns.
  if (shouldHold || _externalHueHold !== shouldHold) {
    _ambientLast = null;
    _manualLightsSynced = false;
  }

  if (_externalHueHold !== shouldHold) {
    _externalHueHold = shouldHold;
    _persistRuntimeState();
    console.log(shouldHold
      ? "[lights] Bulb physically off; holding automation"
      : "[lights] Bulb on; resuming selected RSVP mode");
  }

  return { ok: true, ...state, appColorTakeover: false };
}

async function _releaseHueHoldIfOn() {
  if (!_lightsEnabled) return { ok: true, deferred: true };
  const physical = await _readHuePower();
  if (!physical.ok) return physical;
  if (!physical.on) return { ok: true, deferred: true };
  const release = await _forwardToLights("release", {});
  if (release.ok) {
    _externalHueHold = false;
    _persistRuntimeState();
  }
  return release;
}

let _ambientLast = null;
let _manualLightsSynced = false;

// Solar phase is calculated at boot and at its scheduled edge, not during
// 30-second Hue color-drift writes. Hourly safety handles clock corrections.
const _solarClock = createSolarClock({
  latitude: cfg.SOLAR_LATITUDE,
  longitude: cfg.SOLAR_LONGITUDE,
  onPhaseChange: (phase) => {
    console.log("[solar] Hue palette boundary → " + phase);
    _syncScheduledLights().catch(err => console.warn("[lights] solar phase sync failed:", err.message));
  },
  onError: err => console.warn("[solar] Hue clock:", err.message),
});

async function _syncScheduledLights() {
  // Never turn a light on from any scheduled update, music handoff, or boot.
  if (!_lightsEnabled) return { ok: true, deferred: true };
  const physical = await _readHuePower();
  if (!physical.ok) return physical;
  if (!physical.on || _externalHueHold) return { ok: true, held: true };
  const now = new Date(), phase = _solarClock.phase();
  if (!phase) return { ok: false, reason: "solar_unavailable" };

  const selected = _manualLights?.mode;
  const isClub = !!selected && clubLights.hasScene(selected);
  if (selected && !isClub) {
    if (_manualLightsSynced) return { ok: true, held: true };
    const legacy = await _forwardToLights(`mode/${selected}`, {});
    if (legacy.ok) _manualLightsSynced = true;
    return legacy;
  }
  _manualLightsSynced = false;

  // Send one three-minute Hue fade to a contrasting color, then leave the
  // bridge alone during the irregular hold. No competing 30-second writes.
  // At sunrise/dusk the new solar phase automatically changes the key.
  const desired = lightingCadence.lightingTarget(
    isClub ? selected : "auto", phase, now.getTime(),
    isClub ? _manualLights.startedAt : null,
  );
  if (_ambientLast?.key === desired.key) {
    return { ok: true, held: true, nextChangeAt: desired.nextChangeAt };
  }
  const r = await _forwardToLights("ambient", {
    xy: desired.xy, bri: desired.bri, durMs: desired.durMs,
  });
  if (r.ok) {
    const from = _ambientLast?.color || "startup";
    _ambientLast = desired;
    console.log(`[lights] ${isClub ? selected : "auto"} ${phase}: ${from} → ${desired.color}; fade 180s; next ${new Date(desired.nextChangeAt).toLocaleTimeString()}`);
    const name = isClub ? selected : `ambient-${phase}`;
    if (_lightsScene !== name) {
      _lightsScene = name;
      _persistRuntimeState();
    }
  }
  return r;
}


async function _forwardToLights(action, body) {
  const url = `${cfg.LIGHTS_URL}/${action}`;
  _lightsLastAttemptAt = Date.now();
  try {
    const r = await fetchWithTimeout(url, 3000, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify(body || {}),
    });
    _lightsLastResultOk = r.ok;
    if (r.ok) {
      _lightsLastOkAt = Date.now();
      _lightsLastError = "";
    } else {
      _lightsLastError = `http_${r.status}`;
    }
    return { ok: r.ok, status: r.status };
  } catch (err) {
    _lightsLastResultOk = false;
    _lightsLastError = err && err.name === "AbortError" ? "timeout" : String(err?.message || "lights_unreachable");
    throw err;
  }
}

app.post("/admin/lights/off", async (_req, res) => {
  _lightsEnabled = false;
  _ambientLast = null;
  _persistRuntimeState();
  try {
    const r = await _forwardToLights("off", {});
    return res.status(r.ok ? 200 : 502).json({ ok: r.ok, action: "off", enabled: false, scene: _lightsScene });
  } catch (err) { return res.status(502).json({ ok: false, error: err.message }); }
});

app.post("/admin/lights/on", async (_req, res) => {
  // The only RSVP action allowed to physically turn on the Hue globe.
  _lightsEnabled = true;
  _ambientLast = null;
  _manualLightsSynced = false;
  _persistRuntimeState();
  try {
    const release = await _forwardToLights("release", {});
    if (!release.ok) return res.status(502).json({ ok: false, error: "hue_release_failed" });
    const on = await _forwardToLights("on", {});
    if (!on.ok) return res.status(502).json({ ok: false, error: "lights_on_failed" });
    _externalHueHold = false;
    _persistRuntimeState();
    const result = await _syncScheduledLights();
    return res.status(result.ok ? 200 : 502).json({
      ok: result.ok, action: "on", enabled: true, scene: _lightsScene,
    });
  } catch (err) { return res.status(502).json({ ok: false, error: err.message }); }
});

async function _chooseLights(mode, res, action) {
  _setManualLights(mode);
  try {
    const release = await _releaseHueHoldIfOn();
    if (!release.ok) return res.status(502).json({ ok: false, error: "hue_status_unavailable" });
    const applied = await _syncScheduledLights();
    return res.status(applied.ok ? 200 : 502).json({
      ok: applied.ok, action, scene: _lightsScene, enabled: _lightsEnabled,
      deferred: !!(applied.deferred || applied.held),
    });
  } catch (err) { return res.status(502).json({ ok: false, error: err.message }); }
}

app.post("/admin/lights/scene/:id", async (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  if (!clubLights.hasScene(id)) return res.status(400).json({ ok: false, error: "invalid_club_scene" });
  return _chooseLights(id, res, `scene/${id}`);
});

app.post("/admin/lights/mode/:mode", async (req, res) => {
  const requested = String(req.params.mode || "").toLowerCase();
  const mode = requested === "wrap" ? "lounge" : requested;
  if (!_VALID_MODES.has(mode)) return res.status(400).json({ ok: false, error: "invalid_mode" });
  return _chooseLights(mode, res, `mode/${mode}`);
});

app.post("/admin/lights/auto", async (_req, res) => {
  _clearManualLights();
  try {
    const release = await _releaseHueHoldIfOn();
    if (!release.ok) return res.status(502).json({ ok: false, error: "hue_status_unavailable" });
    const applied = await _syncScheduledLights();
    return res.status(applied.ok ? 200 : 502).json({
      ok: applied.ok, action: "auto", scene: _lightsScene, enabled: _lightsEnabled,
      deferred: !!(applied.deferred || applied.held),
    });
  } catch (err) { return res.status(502).json({ ok: false, error: err.message }); }
});


// ── Video failure recovery ──────────────────────────────────────────────────
// Browser POSTs here when it cannot play /media/:ratingKey (404, codec, network,
// timeout, anything). Server immediately:
//   - Marks the video's ratingKey as suppressed so subsequent polls don't
//     flip back into video mode if Plex still reports the session.
//   - Resumes Plexamp if RSVP paused it (now playing again right away).
//   - Drops _wasVideoMode so the playing-branch logic doesn't re-pause.
// Without this endpoint the server would happily keep telling the browser
// "video active, ratingKey X" while the browser is showing the bg fallback —
// Plexamp would stay paused indefinitely and the music would never come back.
//
// Open to the kiosk only (local-only). Browser POSTs from the same origin.
app.post("/video-failed", async (req, res) => {
  if (!localOnlyRequest(req)) return res.status(403).json({ ok: false, error: "local_only" });
  // Best-effort body — browser sends { mediaUrl, ratingKey? }. We can derive
  // ratingKey from mediaUrl ("/media/<key>") if not provided explicitly.
  if (_radioReturn) return res.json({ ok: true, ignored: true, reason: "radio_handoff_in_progress" });
  if (!_videoMode.active && req.body?.playbackId) return res.json({ ok: true, ignored: true });
  const body      = req.body || {};
  const mediaUrl  = String(body.mediaUrl || "");
  const ratingKey = String(body.ratingKey || videoEvent.ratingKeyFromMediaUrl(mediaUrl) || "");

  // A delayed failure beacon from the previous clip must never tear down the
  // clip that is playing now. Server-driven TV mode therefore requires the
  // browser event to identify the currently active clip.
  if (_videoMode.active && !videoEvent.eventMatchesActiveVideo({ mediaUrl, ratingKey, playbackId: body.playbackId }, _videoMode)) {
    console.warn(`[video] ignored stale/unidentified failure for ratingKey=${ratingKey || "(none)"}`);
    return res.json({ ok: true, ignored: true, ratingKey, suppressed: false });
  }

  if (_videoMode.active) {
    const recovered = videoRecovery.removeFailedActiveClip(_videoMode, ratingKey);
    if (recovered.ok && !recovered.empty) {
      _videoMode = recovered.state;
      _videoMode.positionMs = 0;
      _videoMode.durationMs = 0;
      _videoSeek = null;
      _videoProgressAt = 0;
      _videoQueueRevision++;
      _videoMeta = null;
      _bumpVideoHandoffToken();
      _persistRuntimeState();
      console.warn(`[video-mode] removed failed clip ${ratingKey}; continuing with ${_videoMode.clips[_videoMode.index]?.ratingKey || "next"}`);
      return res.json({ ok: true, ratingKey, removed: true, tvContinues: true });
    }
    if (recovered.ok && recovered.empty) {
      console.warn(`[video-mode] final playable clip failed (${ratingKey})`);
      _videoMode.clips = [];
      _videoQueueRevision++;
      if (_plexampPausedByRsvp) {
        _requestRadioReturn();
      } else {
        await exitVideoMode("admin-stop");
        lastState = _idleState({ ...featuresNow(), error: "" });
      }
      return res.json({ ok: true, ratingKey, removed: true, tvContinues: false });
    }
  }

  // Outside server-driven TV mode, correlate against the last Plex video when
  // available. This retains recovery for ordinary Plex video playback without
  // allowing an old beacon to suppress an unrelated item.
  const lastVideoKey = lastState.media.type === "video" ? String(lastState.media.ratingKey || "") : "";
  if (!_videoMode.active && lastVideoKey && ratingKey && ratingKey !== lastVideoKey) {
    console.warn(`[video] ignored stale Plex-video failure for ratingKey=${ratingKey}`);
    return res.json({ ok: true, ignored: true, ratingKey, suppressed: false });
  }

  const effectiveKey = ratingKey || lastVideoKey;
  if (effectiveKey) {
    _suppressedVideoRatingKey = effectiveKey;
    console.log(`[video] browser reported failure for ratingKey=${effectiveKey} — suppressing and resuming Plexamp`);
  } else {
    console.log("[video] browser reported failure with no ratingKey — resuming Plexamp anyway");
  }

  // Bump the handoff token so any in-flight pause from the video-start path
  // becomes stale. If a pause lands after this, it issues a corrective resume.
  _bumpVideoHandoffToken();
  _wasVideoMode = false;
  plexampResumeIfWePaused();

  res.json({ ok: true, ratingKey: effectiveKey, suppressed: !!effectiveKey });
});

// Art proxy — locked to Plex host only
// Only album-cover images from an identified public release group; no audio.
app.get("/video-cover/:group", (req,res) => {
  if (!videoMedia.UUID.test(req.params.group)) return res.status(400).end();
  res.setHeader("Cache-Control","private, max-age=3600");
  res.redirect(302,"https://coverartarchive.org/release-group/"+req.params.group+"/front-250");
});
// Public cover images only; never proxy Apple audio/preview URLs.
app.get("/video-art", async (req,res) => {
  const url=videoMedia.appleArtUrl(req.query.url);
  if (!url) return res.status(400).end();
  try {
    const response=await fetch(url,{signal:AbortSignal.timeout(7000),redirect:"error"});
    const type=response.headers.get("content-type")||"";
    if (!response.ok || !/^image\/(?:jpeg|png|webp)(?:;|$)/i.test(type) || Number(response.headers.get("content-length")||0)>2*1024*1024) return res.status(502).end();
    const image=Buffer.from(await response.arrayBuffer());
    if (image.length>2*1024*1024) return res.status(502).end();
    res.setHeader("Content-Type",type);
    res.setHeader("Cache-Control","private, max-age=3600");
    res.send(image);
  } catch { res.status(502).end(); }
});
app.get("/art", async (req, res) => {
  const rawUrl = req.query.url;
  if (!rawUrl) return res.status(400).send("missing url");

  const upstream = plexArt.authenticatedSourceUrl(rawUrl, cfg.PLEX_BASE, cfg.PLEX_TOKEN);
  if (!upstream.ok) {
    return res.status(upstream.reason === "forbidden" ? 403 : 400).send(upstream.reason === "forbidden" ? "forbidden" : "invalid url");
  }

  try {
    const r = await fetchWithTimeout(upstream.url, 4000);
    if (!r.ok) return res.status(r.status).send("art_fetch_failed");
    res.setHeader("Content-Type", r.headers.get("content-type") || "image/jpeg");
    // Reuse queued artwork when that track becomes current; cache only in the requesting browser.
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch {
    res.status(502).send("art_fetch_failed");
  }
});

// Media proxy — streams a Plex video file by ratingKey with HTTP range support.
// Looks up the file path from Plex, verifies it's within MEDIA_DIR, then streams it.

const VIDEO_MIME = {
  ".mp4":  "video/mp4",
  ".m4v":  "video/mp4",
  ".mkv":  "video/x-matroska",
  ".mov":  "video/quicktime",
  ".avi":  "video/x-msvideo",
  ".webm": "video/webm",
};

app.get("/media/:ratingKey", async (req, res) => {
  const { ratingKey } = req.params;
  if (!ratingKey || !/^\d+$/.test(ratingKey)) return res.status(400).send("invalid_key");

  // Look up file path from Plex via the parser module.
  let filePath = "";
  let xml      = "";
  try {
    const metaUrl = `${cfg.PLEX_BASE}/library/metadata/${ratingKey}?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}`;
    const r = await fetchWithTimeout(metaUrl, 4000);
    if (!r.ok) {
      console.warn(`[media] Plex metadata returned HTTP ${r.status} for ratingKey=${ratingKey}`);
      return res.status(404).send("plex_metadata_not_found");
    }
    xml = await r.text();
    filePath = plexParser.parseMediaPart(xml);
    if (!filePath) {
      console.warn(`[media] No file path found in Plex metadata for ratingKey=${ratingKey}. XML head: ${xml.slice(0, 200)}`);
      return res.status(404).send("no_file_in_metadata");
    }
  } catch (err) {
    console.warn(`[media] Plex lookup failed for ratingKey=${ratingKey}:`, err.message);
    return res.status(502).send("plex_lookup_failed");
  }

  // Security — compare canonical filesystem paths, not just lexical paths.
  // This blocks a symlink planted inside MEDIA_DIR from escaping to another
  // part of the filesystem.
  let resolved;
  let mediaDir;
  try {
    resolved = fs.realpathSync(filePath);
    mediaDir = fs.realpathSync(cfg.MEDIA_DIR);
  } catch (pathErr) {
    console.warn(`[media] Unable to resolve media path: ${pathErr.message}`);
    return res.status(404).send("file_not_found");
  }
  if (!resolved.startsWith(mediaDir + path.sep) && resolved !== mediaDir) {
    console.warn(`[media] Blocked path outside MEDIA_DIR: resolved=${resolved} mediaDir=${mediaDir}`);
    return res.status(403).send("forbidden");
  }

  let stat;
  try { stat = fs.statSync(resolved); } catch (statErr) {
    console.warn(`[media] File not found at ${resolved}:`, statErr.message);
    return res.status(404).send("file_not_found");
  }
  if (!stat.isFile()) return res.status(404).send("file_not_found");

  const ext      = path.extname(resolved).toLowerCase();
  const mime     = VIDEO_MIME[ext] || "video/mp4";
  const fileSize = stat.size;
  const range    = req.headers.range;

  if (range) {
    const rangeStr = range.replace(/bytes=/, "").trim();
    let start, end;

    if (rangeStr.startsWith("-")) {
      // Suffix range: bytes=-500 (last 500 bytes)
      const suffixLen = parseInt(rangeStr.slice(1), 10);
      start = Number.isFinite(suffixLen) && suffixLen > 0
        ? Math.max(0, fileSize - suffixLen)
        : 0;
      end = fileSize - 1;
    } else {
      const [startStr, endStr] = rangeStr.split("-");
      start = parseInt(startStr, 10);
      end   = endStr ? parseInt(endStr, 10) : fileSize - 1;
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= fileSize) {
      res.setHeader("Content-Range", `bytes */${fileSize}`);
      return res.status(416).send("range_not_satisfiable");
    }

    end = Math.min(end, fileSize - 1);
    const chunk = end - start + 1;
    res.writeHead(206, {
      "Content-Range":  `bytes ${start}-${end}/${fileSize}`,
      "Accept-Ranges":  "bytes",
      "Content-Length": chunk,
      "Content-Type":   mime,
      "Cache-Control":  "no-store",
    });
    fs.createReadStream(resolved, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      "Content-Length": fileSize,
      "Content-Type":   mime,
      "Accept-Ranges":  "bytes",
      "Cache-Control":  "no-store",
    });
    fs.createReadStream(resolved).pipe(res);
  }
});

// Kiosk exit — stops Plexamp playback then kills Chromium
app.post("/api/exit", async (req, res) => {
  const isLocal = localOnlyRequest(req);
  if (!isLocal) {
    const presented = req.get("x-exit-token") || "";
    if (!requestAuth.tokenMatches(cfg.EXIT_API_TOKEN, presented)) {
      return res.status(403).json({ ok: false, error: cfg.EXIT_API_TOKEN ? "forbidden" : "local_only" });
    }
  }

  await refreshPlexampIdentity();
  const stopUrl = `${PLEXAMP_BASE}/player/playback/stop?X-Plex-Token=${encodeURIComponent(cfg.PLEX_TOKEN)}&X-Plex-Target-Client-Identifier=${encodeURIComponent(PLEXAMP_PI_ID)}&X-Plex-Client-Identifier=rsvp-radio&commandID=1`;
  if (PLEXAMP_PI_ID) fetchPlexamp(stopUrl, 2000).catch(() => {});
  setTimeout(() => {
    // Integration tests exercise the route while a real production kiosk may
    // be running on the same Pi. Never let those tests kill its browser.
    if (process.env.RSVP_INTEGRATION_TEST === "1") {
      return res.json({ ok: true, testMode: true });
    }
    exec('pkill -f "chromium.*--kiosk" || true', () => res.json({ ok: true }));
  }, 500);
});

// ── Plex webhook receiver ─────────────────────────────────────────────────────
// Handles media.scrobble only — marks song as played so poll skip detector
// doesn't count it as a skip. Also syncs rating to Plex.

function _parseWebhookBody(body) {
  try {
    const match = body.match(/name="payload"[\s\S]*?Content-Type: application\/json\s*\r?\n\r?\n({[\s\S]*?})\s*\r?\n-+/);
    if (match) return JSON.parse(match[1]);
    const jsonMatch = body.match(/({[\s\S]*"event"[\s\S]*})/);
    if (jsonMatch) return JSON.parse(jsonMatch[1]);
    return null;
  } catch { return null; }
}

app.post("/plex", (req, res) => {
  const presentedWebhookToken = String(req.get("x-rsvp-webhook-token") || req.query?.token || "");
  if (!requestAuth.webhookAllowed({
    remoteAddress: requestAddress(req),
    configuredToken: cfg.PLEX_WEBHOOK_TOKEN,
    presentedToken: presentedWebhookToken,
  })) {
    return res.status(403).json({ ok: false, error: "webhook_forbidden" });
  }

  let body = "";
  let tooLarge = false;

  req.setEncoding("utf8");
  req.on("data", chunk => {
    if (tooLarge) return;
    body += chunk;
    if (Buffer.byteLength(body, "utf8") > cfg.PLEX_WEBHOOK_MAX_BYTES) {
      tooLarge = true;
      res.sendStatus(413);
      req.destroy();
    }
  });

  req.on("end", async () => {
    if (tooLarge) return;

    const payload = _parseWebhookBody(body);
    if (!payload) return res.sendStatus(200);

    const event     = payload.event                      || "unknown";
    const title     = payload.Metadata?.title            || "";
    const artist    = payload.Metadata?.grandparentTitle || "";
    const ratingKey = payload.Metadata?.ratingKey        || "";

    if (event === "media.scrobble") {
      const playerId = payload.Player?.uuid || payload.Player?.machineIdentifier;
      if (trackDJ) {
        await refreshPlexampIdentity();
        if (playerId && playerId !== PLEXAMP_PI_ID) {
          await refreshPlexampIdentity(true);
          if (playerId !== PLEXAMP_PI_ID) return res.sendStatus(200);
        }
      }
      console.log(`[plex-webhook] scrobble | "${title}" by ${artist}`);
      if (_prevPollTrack && _prevPollTrack.ratingKey === ratingKey) {
        _prevPollTrack.scrobbled = true;
      }
      // Dedup against the poll's clean-play path so the same track-end isn't
      // counted (and a strike redeemed) twice.
      if (!_playAlreadyCounted(ratingKey)) {
        skipTracker.recordPlay({ ratingKey, title, artist });
        _markPlayCounted(ratingKey);
        // Use syncRating so Plex rating reflects actual remaining strikes,
        // not a blanket 5-star reset (which would corrupt DJ Intelligence)
        plexSync.syncRating(ratingKey, cfg.PLEX_BASE, cfg.PLEX_TOKEN);
      }
    }

    // Instant track change detection — triggers an immediate poll so the
    // UI and video layer update right away instead of waiting up to POLL_MS
    if (event === "media.play" || event === "media.resume") {
      console.log(`[plex-webhook] ${event} | "${title}" by ${artist}`);
      pollSessions().catch(() => {});
    }

    if (event === "media.pause") {
      console.log(`[plex-webhook] ${event} | "${title}" by ${artist}`);
      pollSessions().catch(() => {});
    }

    // For video stops, delay the poll so the frontend grace period has time to hold.
    // Audio stops poll immediately as before.
    if (event === "media.stop") {
      console.log(`[plex-webhook] ${event} | "${title}" by ${artist}`);
      if (lastState.media.type === "video") {
        // Delay poll by 6s — frontend grace is 12s, giving it time to catch the next video
        setTimeout(() => pollSessions().catch(() => {}), 6000);
      } else {
        pollSessions().catch(() => {});
      }
    }

    res.sendStatus(200);
  });
});

// ── Boot ──────────────────────────────────────────────────────────────────────
const _httpServer = app.listen(cfg.PORT, () => {
  console.log(`[server] RSVP Radio on :${cfg.PORT}`);
  console.log(`[server] Plex: ${cfg.PLEX_BASE} | token: ${cfg.PLEX_TOKEN ? "set ✓" : "NOT SET ✗"}`);
  console.log(`[server] Serving: ${cfg.PUBLIC_DIR}`);
  // Make an empty Plex token impossible to miss: polling otherwise runs while every
  // request returns 401, lastState stays IDLE forever, lights auto-paths
  // never fire, and from the user's POV "everything is broken." Surface it
  // here so journalctl shows the smoking gun on every boot.
  if (!cfg.PLEX_TOKEN) {
    console.error("[server] ┌─────────────────────────────────────────────────────────┐");
    console.error("[server] │ FATAL CONFIG: PLEX_TOKEN is empty                       │");
    console.error("[server] │ Plex polling will return 401 on every call.             │");
    console.error("[server] │ Track detection, lights mode changes, and skip/play     │");
    console.error("[server] │ counters will all silently fail.                        │");
    console.error("[server] │ Fix: set PLEX_TOKEN in the project .env file         │");
    console.error("[server] │      then: sudo systemctl restart rsvp-radio            │");
    console.error("[server] └─────────────────────────────────────────────────────────┘");
  }
  const assets = assetHealth();
  if (!assets.ok) console.warn(`[server] Missing background assets: ${assets.missing.join(", ")}`);
  // Arm the next sunrise/civil-dusk Hue event before the first lighting sync.
  _solarClock.start();
  // Sync all existing skip data to Plex on startup
  // Integration tests use dummy Plex URLs. Never replay the Pi's persisted
  // rating ledger or attempt background rating writes from test children.
  if (process.env.RSVP_INTEGRATION_TEST !== "1") {
    plexSync.syncAll(cfg.PLEX_BASE, cfg.PLEX_TOKEN);
  }
  pollSessions();
  // Reconcile Hue state immediately on boot. The browser is intentionally not
  // a second scheduler anymore, so waiting 30 seconds here would leave a stale
  // scene visible after a server restart.
  (async () => {
    try {
      await _syncScheduledLights();
    } catch (err) {
      console.warn("[lights] startup sync failed:", err.message);
    }
  })();
  _pollIntervalHandle = setInterval(pollSessions, cfg.POLL_MS);
  // 30-second safety checks send Hue colors only when a new hold begins.
  _lightsIntervalHandle = setInterval(() => _syncScheduledLights().catch((err) => console.warn("[lights] schedule sync failed:", err.message)), 30000);
});

let _pollIntervalHandle = null;
let _lightsIntervalHandle = null;

// Clean shutdown — clears the poll interval, closes the HTTP listener, and
// exits. Without this, SIGTERM from the test helper (or systemctl stop) can
// leave the process hanging on the open interval timer.
function _shutdown(signal) {
  console.log(`[server] received ${signal}, shutting down`);
  if (_pollIntervalHandle) clearInterval(_pollIntervalHandle);
  if (_lightsIntervalHandle) clearInterval(_lightsIntervalHandle);
  _solarClock.stop();
  _httpServer.close(() => process.exit(0));
  // If close hangs (open keep-alive sockets), force-exit after 1s.
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGTERM", () => _shutdown("SIGTERM"));
process.on("SIGINT",  () => _shutdown("SIGINT"));