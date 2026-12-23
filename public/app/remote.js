"use strict";
const $ = id => document.getElementById(id);
let state = {}, queue = { clips: [], revision: null }, playlists = [], selected = "", tab = "browse";
let busy = false, polling = false, dragging = false, queryGeneration = 0, renderedRevision = null;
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
    if (tab === "queue" && renderedRevision !== queue.revision) renderQueue();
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
  $("album").textContent = video ? queue.title : radio ? media.album || "" : clip ? "Saved queue · " + queue.title : "";
  $("status").textContent = queue.transitioning ? "Switching playback" : queue.active ? queue.paused ? "TV paused" : queue.progressFresh ? (queue.autoProgram ? ("TV · " + (queue.daypart || "Auto DJ")) : "TV playing") : "TV · waiting for player" : radio ? "Radio playing" : queue.owner === "tv" ? "TV stopped" : "Radio";
  const art = media.artUrl || "";
  if (art && art.startsWith("/")) { if ($("art").getAttribute("src") !== art) $("art").src = art; $("art").hidden = false; $("artFallback").hidden = true; }
  else { $("art").hidden = true; $("artFallback").hidden = false; }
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
  $("radio").disabled = busy || queue.owner !== "tv" || queue.transitioning;
  $("shuffle").setAttribute("aria-pressed", !!queue.shuffle);
  $("adaptive").setAttribute("aria-pressed", queue.adaptive !== false);
  $("repeat").textContent = "Repeat " + (queue.repeat || "all");
  for (const id of ["shuffle", "repeat", "adaptive", "dj"]) $(id).disabled = busy || queue.transitioning;
  $("queueTab").textContent = "Queue · " + queue.clips.length;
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
const settings = changes => edit("settings", { repeat: queue.repeat || "all", shuffle: !!queue.shuffle, adaptive: queue.adaptive !== false, ...changes });
$("play").onclick = () => transport(queue.active && !queue.paused ? "pause" : "resume");
for (const id of ["prev", "next", "stop", "radio", "dj"]) $(id).onclick = () => transport(id);
$("shuffle").onclick = () => settings({ shuffle: !queue.shuffle });
$("adaptive").onclick = () => settings({ adaptive: queue.adaptive === false });
$("repeat").onclick = () => settings({ repeat: ({ all: "one", one: "off", off: "all" })[queue.repeat || "all"] });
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
  label.append(title, detail);
  const buttons = document.createElement("div"); buttons.className = "actions"; buttons.append(...actions);
  item.append(label, buttons); return item;
}
function renderQueue() {
  renderedRevision = queue.revision;
  $("queueCount").textContent = queue.clips.length ? (queue.index + 1) + " of " + queue.clips.length : "Empty";
  const list = $("queueList");
  list.replaceChildren(...queue.clips.map((clip, index) => row(clip,
    index === queue.index ? queue.active ? "Current" : "Resume position" : index < queue.index ? "Played" : "Upcoming",
    [control("Play", () => edit("play", { index })),
      ...(index > queue.index ? [
        control("↑", () => edit("move", { index, to: index - 1 }), index === queue.index + 1),
        control("↓", () => edit("move", { index, to: index + 1 }), index === queue.clips.length - 1),
        control("Remove", () => edit("remove", { index })),
      ] : [])])));
  if (!queue.clips.length) list.textContent = "Start a playlist or DJ session.";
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
  $("listTitle").textContent = query ? "Search results" : playlists.find(p => p.ratingKey === selected)?.title || "Choose a playlist";
  $("playList").hidden = !selected || !!query;
  if (!query && !selected) { $("library").replaceChildren(); return; }
  $("library").textContent = "Loading videos…";
  try {
    const matches = [], seen = new Set();
    for (const playlist of query ? playlists : playlists.filter(p => p.ratingKey === selected)) {
      if (generation !== queryGeneration) return;
      for (const clip of await items(playlist.ratingKey)) {
        if (generation !== queryGeneration) return;
        if (seen.has(clip.ratingKey) || (query && !clip.title.toLowerCase().includes(query))) continue;
        seen.add(clip.ratingKey);
        matches.push({ clip, playlist });
      }
    }
    if (generation !== queryGeneration) return;
    $("library").replaceChildren(...matches.map(({ clip, playlist }) => {
      const payload = { playlistKey: playlist.ratingKey, ratingKey: clip.ratingKey };
      return row(clip, playlist.title, [
        control("Play", () => command("/admin/video/play/" + playlist.ratingKey, { ratingKey: clip.ratingKey })),
        control("Play next", () => edit("next", payload)),
        control("+ Queue", () => edit("add", payload)),
      ]);
    }));
    if (!matches.length) $("library").textContent = "No matching videos.";
  } catch (error) { if (generation === queryGeneration) $("library").textContent = error.message.replaceAll("_", " "); }
}
function renderPlaylists() {
  $("playlists").replaceChildren(...playlists.map(p => {
    const button = control(p.title, () => { selected = p.ratingKey; $("search").value = ""; renderPlaylists(); browse(); });
    button.setAttribute("aria-pressed", p.ratingKey === selected);
    return button;
  }));
}
$("playList").onclick = () => command("/admin/video/play/" + selected);
let searchTimer;
$("search").oninput = () => { ++queryGeneration; clearTimeout(searchTimer); searchTimer = setTimeout(browse, 300); };
$("art").onerror = () => { $("art").hidden = true; $("artFallback").hidden = false; };
async function init() {
  await refresh();
  try { playlists = (await api("/admin/video-playlists")).playlists; renderPlaylists(); }
  catch (error) { message(error.message); }
  setInterval(refresh, 2000);
}
init();
