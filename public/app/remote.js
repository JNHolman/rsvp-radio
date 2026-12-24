"use strict";
const $ = id => document.getElementById(id);
const shortPlaylist = value => String(value || "").replace(/^RSVP TV\s*[-–]\s*/i, "");
let state = {}, queue = { clips: [], revision: null }, playlists = [], selected = "", tab = "browse";
let busy = false, polling = false, dragging = false, queryGeneration = 0, renderedRevision = null, renderedArtRevision = null;
const cache = new Map();

async function api(path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const options = { cache: "no-store", signal: controller.signal };
  if (body !== undefined) Object.assign(options, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const response = await fetch(path, options);
    const result = await response.json();
    if (!response.ok || result.ok === false) throw new Error(result.error || "Request failed");
    return result;
  } finally { clearTimeout(timer); }
}
const message = text => { $("message").textContent = text; };
const time = ms => {
  const seconds = Math.max(0, Math.floor((ms || 0) / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
};

async function refresh() {
  if (polling) return;
  polling = true;
  try {
    const revision = queue.revision === null ? "" : "?revision=" + queue.revision;
    const [nextQueue, nextState] = await Promise.all([api("/admin/video/queue" + revision), api("/state")]);
    queue = { ...queue, ...nextQueue };
    state = nextState;
    renderNow();
    if (tab === "queue" && (renderedRevision !== queue.revision || renderedArtRevision !== queue.artRevision)) renderQueue();
  } catch (error) { message("Connection unavailable: " + error.message); }
  finally { polling = false; }
}
function renderNow() {
  const video = queue.active && state.media?.playbackId === queue.playbackId;
  const radio = queue.owner === "radio" && state.media?.type === "audio";
  const media = video || radio ? state.media : {};
  const clip = queue.clips[queue.index];
  $("title").textContent = media.title || (queue.active ? clip?.title : "Nothing playing") || "Nothing playing";
  $("artist").textContent = media.artist || "";
  $("album").textContent = video || radio ? media.album || "" : clip ? "Saved queue · " + shortPlaylist(queue.title) : "";
  $("status").textContent = queue.transitioning ? "Switching playback" : queue.active ? queue.paused ? "TV paused" : queue.progressFresh ? (queue.autoProgram ? ("TV · " + (queue.daypart || "Auto DJ")) : "TV playing") : "TV · waiting for player" : radio ? "Radio playing" : queue.owner === "tv" ? "TV stopped" : "Radio";
  $("neighborhood").textContent = queue.active ? queue.neighborhood || shortPlaylist(queue.title) : "";
  const art = media.artUrl || "";
  const artImg = $("art"), artFallback = $("artFallback");
  artFallback.textContent = queue.active ? "RSVP TV" : "RSVP RADIO";
  if (art && art.startsWith("/")) {
    if (artImg.getAttribute("src") !== art) {
      artImg.hidden = true; artFallback.hidden = false;
      const reveal = () => {
        if (artImg.getAttribute("src") !== art || !artImg.naturalWidth) return;
        artImg.hidden = false; artFallback.hidden = true;
      };
      artImg.onload = reveal;
      artImg.onerror = () => {
        if (artImg.getAttribute("src") !== art) return;
        artImg.hidden = true; artFallback.hidden = false;
      };
      artImg.src = art;
      if (artImg.complete) reveal();
    }
  } else {
    artImg.removeAttribute("src"); artImg.onload = artImg.onerror = null;
    artImg.hidden = true; artFallback.hidden = false;
  }
  const duration = queue.active ? queue.durationMs : radio ? media.durationMs : 0;
  const elapsed = queue.active ? queue.positionMs : radio ? media.viewOffsetMs : 0;
  if (!dragging) {
    $("seek").max = Math.max(1, duration || 0);
    $("seek").value = elapsed || 0;
    $("elapsed").textContent = time(elapsed);
  }
  $("duration").textContent = duration ? time(duration) : "—";
  $("seek").disabled = busy || !queue.active || !duration || queue.transitioning;
  $("play").textContent = queue.active && !queue.paused ? "Pause" : "Play";
  $("play").disabled = busy || queue.transitioning || !queue.clips.length;
  for (const id of ["prev", "next", "stop"]) $(id).disabled = busy || !queue.active || queue.transitioning;
  $("radio").setAttribute("aria-pressed", queue.owner === "radio");
  $("tv").setAttribute("aria-pressed", queue.owner === "tv" && queue.active);
  $("radio").disabled = busy || queue.owner !== "tv" || queue.transitioning;
  $("tv").disabled = busy || !queue.owner || queue.transitioning || queue.active;
  $("queueTab").textContent = "Up Next · " + Math.max(0,queue.clips.length - (queue.index || 0) - 1);
}
async function command(path, body = {}) {
  if (busy) return;
  busy = true; renderNow(); message("");
  try { await api(path, body); }
  catch (error) { message(error.message === "no_curated_video_neighborhoods" ? "No curated video playlists found in Plex." : error.message.replaceAll("_", " ")); }
  finally {
    busy = false;
    // A concurrent read might have started before this mutation.
    while (polling) await new Promise(resolve => setTimeout(resolve, 40));
    await refresh();
    renderNow();
  }
}
const transport = action => command("/admin/video/" + action);
const edit = (action, extra = {}) => command("/admin/video/queue", { action, revision: queue.revision, ...extra });
$("play").onclick = () => transport(queue.active && !queue.paused ? "pause" : "resume");
for (const id of ["prev", "next", "stop", "radio"]) $(id).onclick = () => transport(id);
$("tv").onclick = () => transport("dj");
$("seek").oninput = () => { dragging = true; $("elapsed").textContent = time(Number($("seek").value)); };
$("seek").onchange = () => { const positionMs = Number($("seek").value); dragging = false; command("/admin/video/seek", { playbackId: queue.playbackId, positionMs }); };
$("seek").onpointercancel = () => { dragging = false; };

function control(label, action, disabled = false) {
  const button = document.createElement("button");
  button.textContent = label; button.onclick = action; button.disabled = disabled;
  return button;
}
function row(clip, subtitle, actions) {
  const item = document.createElement("div"); item.className = "track";
  const label = document.createElement("div"); label.className = "label";
  const title = document.createElement("strong"); title.textContent = clip.title || "Untitled video";
  const detail = document.createElement("small"); detail.textContent = subtitle;
  label.append(title);
  if (subtitle) label.append(detail);
  const buttons = document.createElement("div"); buttons.className = "actions"; buttons.append(...actions);
  item.append(label, buttons); return item;
}
let queueRenderGeneration = 0;
async function renderQueue() {
  const generation = ++queueRenderGeneration;
  renderedRevision = queue.revision;
  renderedArtRevision = queue.artRevision;
  const index = queue.index ?? -1;
  const clips = queue.clips;
  const upcoming = clips.slice(index + 1);
  $("queueCount").textContent = upcoming.length + " upcoming";
  const list = $("queueList");
  function draw(metadata = []) {
    if (generation !== queueRenderGeneration || tab !== "queue" || renderedRevision !== queue.revision) return;
    list.replaceChildren(...upcoming.map((clip, offset) => {
      const i = index + 1 + offset;
      const meta = metadata[offset];
      const matched = meta && String(meta.ratingKey) === String(clip.ratingKey);
      const item = row(matched ? { ...clip, title: meta.title || clip.title } : clip,
        matched ? meta.artist || "Upcoming" : "Upcoming",
        [control("Play", () => edit("play", { index: i })),
         control("↑", () => edit("move", { index: i, to: i - 1 }), offset === 0),
         control("↓", () => edit("move", { index: i, to: i + 1 }), i === clips.length - 1),
         control("Remove", () => edit("remove", { index: i }))]);
      item.classList.add("queue-track");
      const artwork = document.createElement("div");
      artwork.className = "queue-art"; artwork.textContent = "RSVP";
      if (matched && meta.artUrl?.startsWith("/")) {
        const img = document.createElement("img"); img.alt = ""; img.src = meta.artUrl;
        img.onerror = () => { artwork.textContent = "RSVP"; };
        artwork.replaceChildren(img);
      }
      item.prepend(artwork);
      return item;
    }));
    if (!upcoming.length) list.textContent = clips.length ? "No upcoming videos." : "Select TV or choose a neighborhood.";
  }
  draw();
  const previous = clips.slice(0, Math.max(0, index));
  $("history").hidden = !previous.length;
  $("historyTitle").textContent = "Previous videos (" + previous.length + ")";
  $("historyList").replaceChildren(...previous.map((clip, i) => row(clip, "", [control("Play", () => edit("play", { index: i }))])).reverse());
  if (queue.active && upcoming.length) {
    try { const result = await api("/api/up-next"); draw(result.available ? result.tracks : []); } catch {}
  }
}
function switchTab(next) {
  tab = next;
  for (const id of ["browse", "queue"]) {
    $(id).hidden = id !== next;
    $(id + "Tab").classList.toggle("active", id === next);
    $(id + "Tab").setAttribute("aria-pressed", id === next);
  }
  if (next === "queue") renderQueue();
}
$("browseTab").onclick = () => switchTab("browse");
$("queueTab").onclick = () => switchTab("queue");
async function items(key) {
  if (!cache.has(key)) {
    cache.set(key, api("/admin/video/items/" + key).then(response => response.clips).catch(error => { cache.delete(key); throw error; }));
  }
  return cache.get(key);
}
async function browse() {
  const generation = ++queryGeneration;
  const query = $("search").value.toLowerCase().trim();
  $("playlists").hidden = !!query;
  $("listTitle").textContent = query ? "Search results" : shortPlaylist(playlists.find(p => p.ratingKey === selected)?.title) || "Choose a neighborhood";
  $("playList").hidden = !selected || !!query;
  if (!query && !selected) { $("library").replaceChildren(); return; }
  $("library").textContent = "Loading videos…";
  try {
    const matches = [], seen = new Set();
    for (const playlist of query ? playlists : playlists.filter(p => p.ratingKey === selected)) {
      if (generation !== queryGeneration) return;
      for (const clip of await items(playlist.ratingKey)) {
        if (generation !== queryGeneration) return;
        const searchable = [clip.title, clip.artist, clip.fileName].filter(Boolean).join(" ").toLowerCase();
        if (seen.has(clip.ratingKey) || (query && !query.split(/\s+/).every(word => searchable.includes(word)))) continue;
        seen.add(clip.ratingKey);
        matches.push({ clip, playlist });
      }
    }
    if (generation !== queryGeneration) return;
    $("library").replaceChildren(...matches.map(({ clip, playlist }) => {
      const payload = { playlistKey: playlist.ratingKey, ratingKey: clip.ratingKey };
      return row(clip, shortPlaylist(playlist.title), [
        control("Play", () => command("/admin/video/play/" + playlist.ratingKey, { ratingKey: clip.ratingKey, autoProgram: true })),
        control("Play next", () => edit("next", payload)),
        control("+ Queue", () => edit("add", payload)),
      ]);
    }));
    if (!matches.length) $("library").textContent = "No matching videos.";
  } catch (error) { if (generation === queryGeneration) $("library").textContent = error.message.replaceAll("_", " "); }
}
function renderPlaylists() {
  $("playlists").replaceChildren(...playlists.map(p => {
    const button = control(shortPlaylist(p.title), () => { selected = p.ratingKey; $("search").value = ""; renderPlaylists(); browse(); });
    button.setAttribute("aria-pressed", p.ratingKey === selected);
    return button;
  }));
}
$("playList").onclick = () => command("/admin/video/play/" + selected, { autoProgram: true });
let searchTimer;
$("search").oninput = () => {
  ++queryGeneration;
  clearTimeout(searchTimer);
  const searching = !!$("search").value.trim();
  $("playlists").hidden = searching;
  if (searching) {
    $("listTitle").textContent = "Search results";
    $("playList").hidden = true;
    $("library").textContent = "Searching…";
    searchTimer = setTimeout(browse, 300);
  } else browse();
};
$("art").onerror = () => { $("art").hidden = true; $("artFallback").hidden = false; };
async function init() {
  await refresh();
  try { playlists = (await api("/admin/video-playlists")).playlists; renderPlaylists(); }
  catch (error) { message(error.message); }
  setInterval(refresh, 2000);
}
init();
