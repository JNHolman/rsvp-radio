/**
 * public/app/player.js
 * Plex polling and UI updates.
 *
 * - 2000ms poll interval
 * - In-flight guard: skips if previous fetch still running
 * - Change detection: only touches DOM when values actually changed
 * - Uses AbortController + setTimeout for timeout (safe on all Chromium versions)
 */

// ── DOM refs (resolved once at load, not on every poll) ───────────────────────
const _el = {
  status:  document.getElementById("statusText"),
  card:    document.getElementById("nowCard"),
  img:     document.getElementById("artImg"),
  ph:      document.getElementById("ph"),
  title:   document.getElementById("tTitle"),
  artist:  document.getElementById("tArtist"),
  album:   document.getElementById("tAlbum"),
  brand:   document.getElementById("brand"),
};

// ── Change detection cache ────────────────────────────────────────────────────
let _prev = { playing: null, title: null, artist: null, album: null, artUrl: null, mode: null, isVideo: null, ratingKey: null, playbackId: "" };

// ── In-flight guard ───────────────────────────────────────────────────────────
let _busy = false, _lastArtAttempt = 0;

// ── Helpers ───────────────────────────────────────────────────────────────────

function _decode(str) {
  if (!str) return "";
  const t = document.createElement("textarea");
  t.innerHTML = str;
  return t.value;
}

function _artUrl(state) {
  if (!state) return "";
  // Always use relative URLs — the server proxies art through /art
  // Never call Plex directly from the browser
  const url = state.media?.artUrl || "";
  if (url) {
    if (url.startsWith("/")) return url; // relative — let browser resolve
    try { return new URL(url, location.origin).href; } catch (_) {}
  }
  return "";
}

// Safe fetch with timeout — works on all Chromium versions (no AbortSignal.timeout)
function _fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const t    = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { cache: "no-store", signal: ctrl.signal })
    .finally(() => clearTimeout(t));
}

// ── DOM writers (only called when value changed) ──────────────────────────────

function _setStatus(playerState) {
  if (playerState === "playing") {
    _el.status.textContent = "NOW PLAYING";
  } else if (playerState === "paused") {
    _el.status.textContent = "PAUSED";
  } else {
    _el.status.textContent = "IDLE";
  }
}

function _showCard(on) {
  _el.card.classList.toggle("on", !!on);
}

function _setArt(url) {
  _lastArtAttempt = Date.now();
  const img = _el.img;
  img.style.display = "none";
  _el.ph.style.display = "grid";
  img.onload = img.onerror = null;
  if (!url) { img.removeAttribute("src"); return; }
  const reveal = () => {
    if (img.getAttribute("src") !== url || !img.naturalWidth) return;
    img.style.display = "block";
    _el.ph.style.display = "none";
  };
  img.onload = reveal;
  img.onerror = () => {
    if (img.getAttribute("src") !== url) return;
    img.style.display = "none"; _el.ph.style.display = "grid";
  };
  img.src = url;
  if (img.complete) reveal();
}

let _originalDisplayTitle = "";
function _fitCurrentTitle() {
  if (window.RsvpTitleFit && typeof window.RsvpTitleFit.fitElement === "function") {
    window.RsvpTitleFit.fitElement(_el.title, _originalDisplayTitle);
  }
}

function _setMeta(title, artist, album) {
  _originalDisplayTitle = _decode(title) || "—";
  _el.title.textContent = _originalDisplayTitle;
  _el.artist.textContent = _decode(artist) || "—";
  _el.album.textContent = _decode(album) || "—";
  // Fit actual glyph widths within the fixed TV metadata column.
  // Keep names on one line if readable; otherwise choose balanced wraps.
  _fitCurrentTitle();
}

function _setSurface(isVideo) {
  if (_el.brand) {
    _el.brand.replaceChildren();
    const rsvp = document.createElement("span");
    rsvp.className = "rsvp";
    rsvp.textContent = "RSVP";
    _el.brand.append(rsvp, document.createTextNode(isVideo ? " TV" : " RADIO"));
  }
  if (_el.ph) {
    _el.ph.replaceChildren(
      document.createTextNode("RSVP"),
      document.createElement("br"),
      document.createTextNode(isVideo ? "TV" : "RADIO"),
    );
  }
  document.title = isVideo ? "RSVP TV" : "RSVP Radio";
}

// Report the actual kiosk video element, not a wall-clock estimate.
let _transportPlaybackId = "";
let _transportSeekId = "";
let _transportRestored = false;
async function _syncVideoTransport(media) {
  const video = document.getElementById("musicVideo");
  if (!video || !media.playbackId || !video.readyState || !Number.isFinite(video.duration) ||
      video.duration <= 0 || video.getAttribute("src") !== media.mediaUrl) return;
  if (_transportPlaybackId !== media.playbackId) {
    _transportPlaybackId = media.playbackId;
    _transportSeekId = "";
    _transportRestored = false;
  }
  const seek = media.seek;
  if (seek && seek.id !== _transportSeekId) {
    video.currentTime = Math.min(video.duration, seek.positionMs / 1000);
    _transportSeekId = seek.id;
    _transportRestored = true;
  } else if (!_transportRestored) {
    if (media.viewOffsetMs > 0) video.currentTime = Math.min(video.duration, media.viewOffsetMs / 1000);
    _transportRestored = true;
  }
  if (video.seeking) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT);
  try {
    await fetch("/api/video-progress", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ratingKey: media.ratingKey, playbackId: media.playbackId, seekId: _transportSeekId,
        positionMs: Math.round(video.currentTime * 1000), durationMs: Math.round(video.duration * 1000),
      }), signal: controller.signal,
    });
  } catch (_) {} finally { clearTimeout(timer); }
}

// ── Poll ──────────────────────────────────────────────────────────────────────

async function poll() {
  if (_busy) return;
  _busy = true;

  try {
    let state = null;
    try {
      const r = await _fetchWithTimeout(STATE_URL, POLL_TIMEOUT);
      if (r.ok) state = await r.json();
    } catch (_) { /* preserve current display/playback across transient transport failures */ }
    if (!state || !state.media) return;

    const media       = state?.media       || {};
    const mediaType   = media.type         || "idle";
    const playerState = media.playerState  || "";

    const playing = !!(
      (mediaType === "audio" || mediaType === "video") &&
      playerState === "playing"
    );

    const activeMedia = !!(
      (mediaType === "audio" || mediaType === "video") &&
      (playerState === "playing" || playerState === "paused")
    );

    if (typeof window.renderTvOverlayState === "function") window.renderTvOverlayState(state);

    if (state.radioReturn?.id) {
      // The receiver must not start while the browser video is still audible.
      // Stop the real media element first, then acknowledge this exact handoff.
      exitMusicVideoMode();
      _prev.isVideo = false;
      _prev.ratingKey = null;
      _prev.playbackId = "";
      _prev.playing = false;
      _setSurface(false);
      _el.status.textContent = "RETURNING TO RADIO";
      _showCard(false);
      if (!state.radioReturn.kioskConfirmed) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT);
        try {
          await fetch("/api/radio-ready", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ handoffId: state.radioReturn.id }),
            signal: controller.signal,
          });
        } catch (_) { /* acknowledge again on the next successful state poll */ }
        finally { clearTimeout(timer); }
      }
      return;
    }

    if (!activeMedia) {
      _setStatus("idle");
      _showCard(false);
      if (_prev.isVideo) {
        _prev.isVideo = false;
        _prev.ratingKey = null;
        _prev.playbackId = "";
        _setSurface(false);
        exitMusicVideoMode();
      }
      if (_prev.playing !== false) _prev.playing = false;
      return;
    }

    // Something is playing.
    _setStatus(playerState || "idle");

    const isVideo   = mediaType === "video";
    const ratingKey = String(media.ratingKey || "");
    const mediaUrl  = media.mediaUrl || "";
    const playbackId = String(media.playbackId || "");

    if (!isVideo && _prev.isVideo === null) _setSurface(false);

    // ── Playing ───────────────────────────────────────────────────────────────
    if (playing && _prev.playing !== true) {
      _prev.playing = true;
    }

    const sameVideo = isVideo &&
      _prev.isVideo &&
      _prev.ratingKey &&
      String(_prev.ratingKey) === ratingKey && _prev.playbackId === playbackId;

    const localEnded = typeof isMusicVideoEnded === "function" && isMusicVideoEnded();
    const localVideoFailed = isVideo && mediaUrl &&
      typeof isMusicVideoFailed === "function" && isMusicVideoFailed(mediaUrl, playbackId);

    // ── Music video mode ──────────────────────────────────────────────────────
    // NEW VIDEO LOADS FIRST — before any ended/failed guard
    // This ensures Video B loads immediately even if Video A just ended
    if (isVideo && mediaUrl && !localVideoFailed && !sameVideo) {
      _prev.isVideo   = isVideo;
      _prev.ratingKey = ratingKey;
      _prev.playbackId = playbackId;
      _setSurface(true);
      await enterMusicVideoMode(mediaUrl, playerState || "playing", playbackId, media.volumeGain);
    } else if (sameVideo && !localEnded && !localVideoFailed) {
      syncMusicVideoState(mediaUrl, playbackId, playerState);
    } else if (!isVideo && _prev.isVideo) {
      // Only exit video mode if ratingKey also changed — Plex can misreport
      // a paused video as type "audio", so don't exit just because the type flipped
      const ratingKeyChanged = ratingKey && _prev.ratingKey && ratingKey !== _prev.ratingKey;
      const ratingKeyGone    = !ratingKey;
      if (ratingKeyChanged || ratingKeyGone) {
        _prev.isVideo   = false;
        _prev.ratingKey = null;
        _prev.playbackId = "";
        _setSurface(false);
        exitMusicVideoMode();
      }
    }

    // SAME ENDED VIDEO — hold black, don't show card
    if (sameVideo && localEnded) {
      _showCard(false);
      _el.status.textContent = "LOADING NEXT VIDEO";
      return;
    }

    // FAILED VIDEO — hide card, show failure status
    if (localVideoFailed) {
      _showCard(false);
      _el.status.textContent = "VIDEO FAILED";
      return;
    }

    if (isVideo && mediaUrl) await _syncVideoTransport(media);
    _showCard(true);

    // Metadata — write only on change
    const title  = media.title  || "";
    const artist = media.artist || "";
    const album  = media.album  || "";
    if (title !== _prev.title || artist !== _prev.artist || album !== _prev.album) {
      _prev.title  = title;
      _prev.artist = artist;
      _prev.album  = album;
      _setMeta(title, artist, album);
    }

    // Artwork — write only on change
    const url = _artUrl(state);
    if (url !== _prev.artUrl || (url && _el.img.style.display === "none" && Date.now()-_lastArtAttempt >= 12000)) {
      _prev.artUrl = url;
      _setArt(url);
    }

  } finally {
    _busy = false;
  }
}

function startPolling() {
  // Refit after fonts finish loading and when Chromium changes output size.
  window.addEventListener("resize", _fitCurrentTitle);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(_fitCurrentTitle).catch(() => {});
  }
  poll();
  setInterval(poll, POLL_MS);
}