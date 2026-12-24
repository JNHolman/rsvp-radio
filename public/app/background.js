/**
 * public/app/background.js
 * Background video crossfade and memory-safe reload.
 *
 * Rules:
 *   1. Always load into the BACK buffer first.
 *   2. Only detach the FRONT buffer after back is playing and faded in.
 *   3. Boot: one load, one play, done — no swap on startup.
 *   4. Reload uses the same crossfade path as a day/night swap — no gap, no flash.
 */

const _bgA = document.getElementById("bgA");
const _bgB = document.getElementById("bgB");

const _artDay = document.getElementById("artDay");
const _artNight = document.getElementById("artNight");
const _stage = document.querySelector(".stage");
const ART_DAY = "/assets/bg/rsvp_day_art.webp";
const ART_NIGHT = "/assets/bg/rsvp_night_art.webp";
let _artReady = false;
const HORIZON_REVEAL_MS = 10000;
let _activeArtwork = null;
let _horizonTimer = null;
let _horizonSettleTimer = null;

// Reveal stationary artwork from sky to waterfront with a feathered mask.
// Keep the outgoing image underneath for the full 10-second reveal.
function _finishHorizonReveal() {
  if (_horizonTimer !== null) {
    clearTimeout(_horizonTimer);
    _horizonTimer = null;
  }
  if (_horizonSettleTimer !== null) {
    clearTimeout(_horizonSettleTimer);
    _horizonSettleTimer = null;
  }

  // Do not let the old artwork's default 1.2s opacity transition restart
  // as its horizon class disappears. On a NIGHT -> DAY switch, the night
  // image is stacked above day and otherwise flashes back over it.
  // Temporarily disable opacity transitions until both layers are settled.
  for (const art of [_artDay, _artNight]) {
    art.style.transition = "none";
    art.classList.remove("horizon-incoming", "horizon-outgoing", "horizon-reveal");
    art.classList.toggle("on", art === _activeArtwork);
  }
  _stage.classList.remove("horizon-transition");
  _horizonSettleTimer = setTimeout(() => {
    _horizonSettleTimer = null;
    for (const art of [_artDay, _artNight]) art.style.removeProperty("transition");
  }, 200);
}

// Ambient videos remain visible when the artwork assets are missing.
function _setArtworkForSource(src) {
  if (!_artReady || !src) return;
  const requested = src === BG_DAY ? _artDay : _artNight;
  const incoming = requested.naturalWidth > 0 ? requested : null;
  const outgoing = _activeArtwork;

  if (incoming !== outgoing) {
    _finishHorizonReveal();
    _activeArtwork = incoming;
    const reduceMotion = window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (incoming && outgoing && outgoing.naturalWidth > 0 && !reduceMotion && !_inMusicMode) {
      outgoing.classList.add("on", "horizon-outgoing");
      incoming.classList.add("on", "horizon-incoming", "horizon-reveal");
      _stage.classList.add("horizon-transition");
      _horizonTimer = setTimeout(_finishHorizonReveal, HORIZON_REVEAL_MS + 100);
    } else {
      _artDay.classList.toggle("on", incoming === _artDay);
      _artNight.classList.toggle("on", incoming === _artNight);
    }
  }

  // Match text contrast to the loaded artwork; no phase class uses fallback colors.
  _stage.classList.toggle("art-phase-day", incoming === _artDay);
  _stage.classList.toggle("art-phase-night", incoming === _artNight);
}
function _bootArtwork() {
  if (_artReady) return;
  _artReady = true;
  for (const [img, path] of [[_artDay, ART_DAY], [_artNight, ART_NIGHT]]) {
    img.addEventListener("load", () => _setArtworkForSource(_currentSrc));
    img.addEventListener("error", () => console.info("[bg] Artwork not installed; using ambient video fallback:", path));
    img.src = path;
  }
}

let _front      = _bgA;
let _back       = _bgB;
let _currentSrc = null;
let _lastReload = Date.now();

let _lastSolarPhase = null;
let _solarWarned = false;
let _nextSolarTransitionAt = null;
let _solarClockStarted = false;
let _solarTimer = null;
let _solarRefreshInFlight = null;
let _solarRefreshQueued = false;
const SOLAR_RETRY_MS = 60000;
const SOLAR_SAFETY_MS = 60 * 60 * 1000;

// Set a single timer for the precise server-computed sunrise or civil dusk.
// If the endpoint is unavailable, retry after one minute; never poll every 20s.
function _armSolarTransition(when) {
  _nextSolarTransitionAt = when;
  if (!_solarClockStarted) return;
  if (_solarTimer !== null) clearTimeout(_solarTimer);
  const wait = Number.isFinite(when)
    ? Math.max(750, Math.min(when - Date.now(), 2147483647))
    : SOLAR_RETRY_MS;
  _solarTimer = setTimeout(() => {
    _solarTimer = null;
    _reconcileSolarClock().catch(err => console.warn("[bg] Solar timer:", err.message));
  }, wait);
}

// Coalesce a scheduled event, a preview button press, and a wake-up refresh.
// A preview notification that arrives during a request is processed afterward.
async function _reconcileSolarClock() {
  if (_solarRefreshInFlight) {
    _solarRefreshQueued = true;
    return _solarRefreshInFlight;
  }
  const run = (async () => {
    do {
      _solarRefreshQueued = false;
      // Video playback owns the screen, but the solar clock still advances.
      if (_inMusicMode) await _desiredBackground();
      else await swapBackgroundIfNeeded(false);
    } while (_solarRefreshQueued);
  })();
  _solarRefreshInFlight = run;
  try { await run; } finally { _solarRefreshInFlight = null; }
}

// Sun times are computed by the Pi using its configured Louisville timezone.
// Keep the last confirmed value on a temporary server error; fixed hours are
// used only if the solar endpoint has never returned a valid response.
async function _desiredBackground() {
  // All preview DAY / NIGHT / AUTO selections come from the isolated
  // :3001 solar endpoint. Ignore stale ?art= links so they cannot freeze
  // the artwork while the preview controls and Hue follow a new phase.
  try {
    const response = await fetch("/api/solar-state", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const solar = await response.json();
    if (solar.phase !== "day" && solar.phase !== "night") throw new Error("Invalid phase");
    _lastSolarPhase = solar.phase;
    const nextAt = Date.parse(solar.nextTransition || "");
    _armSolarTransition(Number.isFinite(nextAt) ? nextAt : null);
    _solarWarned = false;
  } catch (err) {
    if (!_solarWarned) console.warn("[bg] Solar phase unavailable; retaining last known phase:", err.message);
    _solarWarned = true;
    _armSolarTransition(null);
  }
  const day = _lastSolarPhase === null ? isDayTime() : _lastSolarPhase === "day";
  return day ? BG_DAY : BG_NIGHT;
}

// ── Internals ─────────────────────────────────────────────────────────────────

function _setSrc(video, src) {
  if (video.getAttribute("src") !== src) {
    video.setAttribute("src", src);
    video.load();
  }
}

function _detach(video) {
  try { video.pause(); } catch (_) {}
  video.classList.remove("on");
  video.removeAttribute("src");
  try { video.load(); } catch (_) {}
}

async function _crossfadeTo(src) {
  const oldFront = _front;
  const oldBack  = _back;

  _setSrc(oldBack, src);
  try { await oldBack.play(); } catch (_) {}

  oldBack.classList.add("on");
  oldFront.classList.remove("on");

  // Detach old front after CSS transition finishes
  setTimeout(() => {
    _detach(oldFront);
    _front      = oldBack;
    _back       = oldFront;
    _currentSrc = src;
  }, BG_CROSSFADE_MS + 50);
}

// ── Public API ────────────────────────────────────────────────────────────────

async function bootBackground() {
  _bootArtwork();
  _currentSrc = await _desiredBackground();
  _setSrc(_front, _currentSrc);
  _front.classList.add("on");
  _setArtworkForSource(_currentSrc);
  try { await _front.play(); } catch (_) {}
  _detach(_back);
}

async function swapBackgroundIfNeeded(force = false) {
  // Never swap ambient background while music video is active
  if (_inMusicMode) return;
  const want = await _desiredBackground();
  if (!force && want === _currentSrc) return;
  await _crossfadeTo(want);
  _setArtworkForSource(want);
}

async function reloadCurrentVideoIfDue() {
  // Never reload ambient background while music video is active
  if (_inMusicMode) return;
  if (Date.now() - _lastReload < BG_RELOAD_MS) return;
  _lastReload = Date.now();
  console.log("[bg] Reloading video through back buffer");
  await _crossfadeTo(_currentSrc);
}

function startBackgroundTimers() {
  if (_solarClockStarted) return;
  _solarClockStarted = true;
  _armSolarTransition(_nextSolarTransitionAt);

  // One occasional safety reconciliation catches clock adjustments and missed
  // timers after sleep; it is not the normal day/night change mechanism.
  setInterval(() => {
    _reconcileSolarClock().catch(err => console.warn("[bg] Solar safety:", err.message));
  }, SOLAR_SAFETY_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) _reconcileSolarClock().catch(() => {});
  });
  window.addEventListener("pageshow", () => _reconcileSolarClock().catch(() => {}));
  window.addEventListener("online", () => _reconcileSolarClock().catch(() => {}));

  // The isolated test server pushes DAY/NIGHT/AUTO button changes immediately.
  // Production needs no push channel: its exact nextTransition is sufficient.
  if (window.RSVP_PREVIEW_MODE === true && typeof EventSource !== "undefined") {
    const events = new EventSource("/api/solar-events");
    events.addEventListener("open", () => _reconcileSolarClock().catch(() => {}));
    events.addEventListener("phase", () => _reconcileSolarClock().catch(() => {}));
  }

  // Existing media reload maintenance stays independent of the solar clock.
  setInterval(reloadCurrentVideoIfDue, 60 * 1000);
}

// ── Music video mode ──────────────────────────────────────────────────────────
// enterMusicVideoMode() fades in a #musicVideo element over the ambient bg.
// exitMusicVideoMode()  fades it back out and cleans up.
// The background videos keep running behind it — no gap on exit.

const _musicVideo   = document.getElementById("musicVideo");
const _blackHold    = document.getElementById("blackHold");
const _videoBackdrop = document.getElementById("videoBackdrop");
let _backdropTimer = null, _backdropTime = -1;
// Reuse the single decoded video, not a second audio/video stream.
// Low-resolution samples are enough for a soft side fill.
function _stopVideoBackdrop() {
  if (_backdropTimer !== null) clearInterval(_backdropTimer);
  _backdropTimer = null; _backdropTime = -1;
  _stage.classList.remove("videoPillarbox");
}
function _startVideoBackdrop(token) {
  _stopVideoBackdrop();
  const w = _musicVideo.videoWidth, h = _musicVideo.videoHeight;
  if (!_videoBackdrop || !w || !h || w/h > 1.5) return;
  let ctx;
  try { ctx = _videoBackdrop.getContext("2d", {alpha:false}); } catch (_) { return; }
  if (!ctx) return;
  const cw = _videoBackdrop.width, ch = _videoBackdrop.height;
  const sourceH = Math.min(h,w*ch/cw), sourceW = Math.min(w,h*cw/ch);
  const paint = () => {
    if (_cleanupToken !== token || !_inMusicMode || _musicEnded) { _stopVideoBackdrop(); return; }
    if (_musicVideo.readyState < 2 || _musicVideo.currentTime === _backdropTime) return;
    try {
      ctx.drawImage(_musicVideo,(w-sourceW)/2,(h-sourceH)/2,sourceW,sourceH,0,0,cw,ch);
      _backdropTime = _musicVideo.currentTime;
      _stage.classList.add("videoPillarbox");
    } catch (_) { _stopVideoBackdrop(); }
  };
  _backdropTimer = setInterval(paint,250);
  paint();
}
let _inMusicMode    = false;
let _musicActiveKey = null;
let _cleanupToken   = 0;
let _musicEnded     = false;
let _musicDesiredPaused = false;
// Failed video cooldown — if a mediaUrl fails, don't retry it for 20 seconds
const _failedUrls   = new Map(); // mediaUrl → failedAtMs
const FAIL_COOLDOWN_MS = 20000;

function isMusicVideoEnded() { return _musicEnded; }
function _videoInstance(mediaUrl, playbackId) { return playbackId || mediaUrl; }
function isMusicVideoFailed(mediaUrl, playbackId) { return _isFailedUrl(_videoInstance(mediaUrl, playbackId)); }

function _isFailedUrl(mediaUrl) {
  const failedAt = _failedUrls.get(mediaUrl);
  if (!failedAt) return false;
  if (Date.now() - failedAt > FAIL_COOLDOWN_MS) {
    _failedUrls.delete(mediaUrl);
    return false;
  }
  return true;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function _showBlackHold(on) {
  if (_blackHold) _blackHold.classList.toggle("on", !!on);
}

// A failed HTTP acknowledgement must not strand an ended clip. Retries are
// scoped to the current playback occurrence and stop as soon as it changes.
async function _reportPlaybackEvent(route, body, token) {
  let retryMs = 250;
  while (_cleanupToken === token) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.ok) {
        if (typeof poll === "function") poll();
        return;
      }
    } catch (_) { /* retry while this occurrence remains current */ }
    finally { clearTimeout(timeout); }
    if (_cleanupToken !== token) return;
    await new Promise(resolve => setTimeout(resolve, retryMs));
    retryMs = Math.min(5000, retryMs * 2);
  }
}

// Full cleanup on video failure — invalidates any pending event listeners.
// Also notifies the server so it can resume Plexamp and stop reporting the
// failed video as active. Without this, the server stays in video mode while
// the browser is in audio mode — Plexamp stays paused, no music plays.
function failMusicVideoMode(mediaUrl, playbackId = "") {
  ++_cleanupToken;
  _stopVideoBackdrop();
  if (mediaUrl) _failedUrls.set(_videoInstance(mediaUrl, playbackId), Date.now()); // cooldown this occurrence
  if (_failedUrls.size > 100) _failedUrls.delete(_failedUrls.keys().next().value);
  _inMusicMode    = false;
  _musicActiveKey = null;
  _musicEnded     = false;
  _showBlackHold(false);
  _stage.classList.remove("videoMode");
  _musicVideo.classList.remove("on");
  _musicVideo.removeAttribute("src");
  try { _musicVideo.load(); } catch (_) {}
  document.getElementById("nowCard")?.classList.remove("on");
  swapBackgroundIfNeeded(true);

  // Report failure reliably without blocking cleanup or retrying old clips.
  if (mediaUrl) _reportPlaybackEvent("/video-failed", { mediaUrl, playbackId }, _cleanupToken);
}

async function enterMusicVideoMode(mediaUrl, playerState = "playing", playbackId = "", volumeGain = 1) {
  const instance = _videoInstance(mediaUrl, playbackId);
  if (_inMusicMode && _musicActiveKey === instance) return;
  // TV playback always takes priority over an in-progress solar reveal.
  _finishHorizonReveal();

  // Don't retry a recently failed video — prevents retry loop
  if (_isFailedUrl(instance)) {
    console.warn("[bg] Skipping recently failed video:", mediaUrl);
    return;
  }

  _stage.classList.add("videoMode");

  // Hide ambient backgrounds, show explicit black hold during transition
  _front.classList.remove("on");
  _back.classList.remove("on");
  _showBlackHold(true);

  const myToken = ++_cleanupToken;
  _stopVideoBackdrop();

  if (_inMusicMode && _musicActiveKey !== instance) {
    // Hard stop old video audio immediately — don't wait for fade
    try { _musicVideo.pause(); _musicVideo.currentTime = 0; } catch (_) {}
    _musicVideo.removeAttribute("src");
    try { _musicVideo.load(); } catch (_) {}
    _musicVideo.classList.remove("on");
    document.getElementById("nowCard")?.classList.remove("on");
    if (_cleanupToken !== myToken) return;
  }

  _inMusicMode    = true;
  _musicActiveKey = instance;
  _musicEnded     = false;
  _musicDesiredPaused = playerState === "paused";

  // ── Attach listeners BEFORE setting src ──────────────────────────────────
  // Fast local files can fire events before listeners are attached if src is set first.

  // Metadata load timeout — if video doesn't load in 8s, treat as failure
  const loadTimer = setTimeout(() => {
    if (_cleanupToken === myToken) {
      console.warn("[bg] Video metadata timeout:", mediaUrl);
      failMusicVideoMode(mediaUrl, playbackId);
    }
  }, 8000);

  _musicVideo.addEventListener("ended", function onEnded() {
    if (_cleanupToken !== myToken) return;
    clearTimeout(loadTimer);
    _musicEnded = true;
    _stopVideoBackdrop();
    console.log("[bg] Video ended naturally");
    // Correlated acknowledgements make retries safe, including repeated media.
    _reportPlaybackEvent("/api/log", { event: "ended", mediaUrl, playbackId }, myToken);
    _musicVideo.classList.remove("on");
    _showBlackHold(true);
    document.getElementById("nowCard")?.classList.remove("on");
  }, { once: true });

  _musicVideo.addEventListener("playing", function onPlaying() {
    if (_cleanupToken !== myToken) return;
    clearTimeout(loadTimer);
    _showBlackHold(false);
    _musicVideo.classList.add("on");
    document.getElementById("nowCard")?.classList.add("on");
  }, { once: true });

  _musicVideo.addEventListener("loadedmetadata", function onMeta() {
    if (_cleanupToken !== myToken) return;
    _startVideoBackdrop(myToken);
    if (_musicDesiredPaused) {
      // A successfully loaded but intentionally paused clip is not a failure.
      clearTimeout(loadTimer);
      _showBlackHold(false);
      _musicVideo.classList.add("on");
    } else {
      _playMusicVideo(mediaUrl, playbackId, myToken);
    }
  }, { once: true });

  // Error handler — catches 404, 403, codec failures etc.
  _musicVideo.addEventListener("error", function onError() {
    if (_cleanupToken !== myToken) return;
    clearTimeout(loadTimer);
    // Send one narrow telemetry beacon so playback failures are visible in
    // journalctl can show what went wrong. Single fire, never re-attached
    // (listener is { once: true }), no main-thread cost during normal play.
    try {
      const err = _musicVideo.error;
      const body = JSON.stringify({
        event:        "error",
        mediaUrl,
        playbackId,
        currentTime:  Number.isFinite(_musicVideo.currentTime) ? _musicVideo.currentTime : 0,
        duration:     Number.isFinite(_musicVideo.duration)    ? _musicVideo.duration    : 0,
        readyState:   _musicVideo.readyState,
        networkState: _musicVideo.networkState,
        errorCode:    err ? err.code : 0,
        errorMsg:     err ? err.message || "" : "",
      });
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/log", new Blob([body], { type: "application/json" }));
      } else {
        fetch("/api/log", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
      }
    } catch (_) {}
    console.warn("[bg] Video element error:", mediaUrl);
    failMusicVideoMode(mediaUrl, playbackId);
  }, { once: true });

  // Set src AFTER listeners are attached
  _musicVideo.volume = Number.isFinite(volumeGain) ? Math.max(0,Math.min(1,volumeGain)) : 1;
  _musicVideo.src = mediaUrl;
}

function _playMusicVideo(mediaUrl, playbackId, token) {
  _musicVideo.play().catch((err) => {
    if (_cleanupToken !== token || _musicDesiredPaused || err?.name === "AbortError") return;
    console.warn("[bg] Video play failed:", err.message);
    failMusicVideoMode(mediaUrl, playbackId);
  });
}

function syncMusicVideoState(mediaUrl, playbackId, playerState) {
  if (!_inMusicMode || _musicActiveKey !== _videoInstance(mediaUrl, playbackId) || _musicEnded) return;
  const paused = playerState === "paused";
  if (paused === _musicDesiredPaused) return;
  _musicDesiredPaused = paused;
  if (paused) {
    _musicVideo.pause();
  } else if (_musicVideo.readyState >= 1) {
    // Explicit resume only; periodic polling must never restart an ended clip.
    _playMusicVideo(mediaUrl, playbackId, _cleanupToken);
  }
}

function exitMusicVideoMode() {
  if (!_inMusicMode) return;
  _stage.classList.remove("videoMode");
  const myToken = ++_cleanupToken; // invalidate pending listeners and old cleanup
  _stopVideoBackdrop();
  _inMusicMode    = false;
  _musicActiveKey = null;
  _musicEnded     = false;

  // Stop video/audio immediately. The old fade-delayed cleanup could leave
  // video audio audible underneath a newly-started Radio session.
  try { _musicVideo.pause(); _musicVideo.currentTime = 0; } catch (_) {}
  _musicVideo.classList.remove("on");
  _musicVideo.removeAttribute("src");
  try { _musicVideo.load(); } catch (_) {}
  _showBlackHold(false);
  swapBackgroundIfNeeded(true);
}

function isMusicVideoMode() { return _inMusicMode; }