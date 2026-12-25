"use strict";

// TV's curated neighborhoods are independent of Radio's four modes. The
// compatibility mode is only used by the existing manual mode controls.
const NEIGHBORHOODS = [
  ["Lounge", "smooth", "lounge", ["Lounge"]],
  ["Grown & Smooth", "smooth", "lounge", ["Grown and Smooth", "Grown and Smooth R&B", "80s R&B Essentials"]],
  ["Soul Sessions", "smooth", "rnb", ["Soul Sessions"]],
  ["R&B Day Party", "day", "rnb", ["R&B Day Party", "R&B Brunch", "New R&B"]],
  ["Cookout Hits", "day", "lounge", ["Cookout", "Cookout Hits", "Cookout / Family Reunion", "Family Reunion"]],
  ["90s Hits", "nostalgia", "lounge", ["90s Hits", "90s Essentials", "90s R&B Essentials"]],
  ["2000s Hits", "nostalgia", "lounge", ["2000s Hits", "2000s Essentials", "2000s R&B Essentials"]],
  ["Throwback Hits", "nostalgia", "lounge", ["Throwback Hits", "Throwbacks"]],
  ["Funk / Disco", "day", "lounge", ["Funk", "Disco", "Funk / Disco", "Funk / Disco / Boogie"]],
  ["Golden Age Hip-Hop", "nostalgia", "rap", ["Golden Age Hip-Hop"]],
  ["Southern Soul / Trail Ride", "day", "rnb", ["Southern Soul", "Southern Soul / Trail Ride", "Trail Ride"]],
  ["R&B Party / Uptempo", "party", "rnb", ["R&B Party / Uptempo", "Uptempo R&B", "R&B Party"]],
  ["Blend / Rap-R&B", "party", "rnb", ["Blend / Rap-R&B", "Blend / Rap-R&B Crossover", "Rap-R&B Crossover"]],
  ["Game Night", "party", "rap", ["Game Night"]],
  ["Party / Club Rap", "party", "rap", ["Party / Club Rap", "Party Rap", "Club Rap", "Club Lit"]],
  ["Twerk", "party", "rap", ["Twerk", "Twerk Sumthin"]],
  ["Street Rap", "party", "rap", ["Street Rap"]],
  ["90s Slow Jams", "slow", "rnb", ["90s Slow Jams"]],
  ["2000s Slow Jams", "slow", "rnb", ["2000s Slow Jams"]],
  ["2010–2026 Slow Jams", "slow", "rnb", ["2010–2026 Slow Jams", "2010s Slow Jams", "2020s Slow Jams", "Current Slow Jams"]],
  ["Ultimate Slow Jams", "slow", "rnb", ["Ultimate Slow Jams", "Super Slow Jams", "Slow Jams"]],
  ["Bedroom / Sensual", "slow", "rnb", ["Bedroom / Sensual", "Bedroom", "Sensual"]],
].map(([name, family, mode, aliases]) => ({ name, family, mode, aliases }));

function normalizeTitle(title) {
  return String(title || "").toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^rsvp(?: tv)? /, "")
    .replace(/ (?:music )?videos?$/, "")
    .trim();
}

const BY_TITLE = new Map(NEIGHBORHOODS.flatMap(n =>
  [n.name, ...n.aliases].map(title => [normalizeTitle(title), n])));

function neighborhoodForTitle(title) {
  return BY_TITLE.get(normalizeTitle(title)) || null;
}

// Ordered by local time. Weights favor the core program while preserving
// compatible alternatives; they never cause an interruption mid-queue.
const DAYPARTS = [
  { start: 0, label: "Late Night", weights: {
    "90s Slow Jams": 6, "2000s Slow Jams": 6, "2010–2026 Slow Jams": 5,
    "Ultimate Slow Jams": 5, "Bedroom / Sensual": 4, "Grown & Smooth": 2,
    "Lounge": 2, "Soul Sessions": 2,
  } },
  { start: 5, label: "Morning Lounge", weights: {
    "Lounge": 6, "Grown & Smooth": 5, "Soul Sessions": 5, "R&B Day Party": 2,
  } },
  { start: 10, label: "Brunch & Cookout", weights: {
    "R&B Day Party": 6, "Cookout Hits": 6, "90s Hits": 4, "2000s Hits": 4,
    "Soul Sessions": 3, "Funk / Disco": 3, "Southern Soul / Trail Ride": 2,
    "Lounge": 2, "Grown & Smooth": 2,
  } },
  { start: 14, label: "Afternoon Hits", weights: {
    "90s Hits": 6, "2000s Hits": 6, "Throwback Hits": 5, "Cookout Hits": 5,
    "R&B Party / Uptempo": 4, "R&B Day Party": 3, "Blend / Rap-R&B": 3,
    "Funk / Disco": 2, "Southern Soul / Trail Ride": 2, "Golden Age Hip-Hop": 3,
  } },
  { start: 18, label: "Game Night & Party", weights: {
    "Game Night": 6, "Party / Club Rap": 5, "R&B Party / Uptempo": 4,
    "Twerk": 3, "Street Rap": 3, "Blend / Rap-R&B": 3,
    "Throwback Hits": 2, "2000s Hits": 2, "90s Hits": 2,
  } },
  { start: 23, label: "Late Night", weights: null },
];
DAYPARTS[DAYPARTS.length - 1].weights = DAYPARTS[0].weights;

function daypartForDate(date = new Date()) {
  return DAYPARTS.findLast(p => date.getHours() >= p.start) || DAYPARTS[0];
}

function chooseVideoPlaylist(playlists, { date = new Date(), currentKey = "", currentTitle = "", random = Math.random } = {}) {
  const program = daypartForDate(date);
  const current = neighborhoodForTitle(currentTitle);
  const choices = playlists.map(playlist => ({
    playlist, neighborhood: neighborhoodForTitle(playlist.title),
  })).filter(c => c.neighborhood && String(c.playlist.ratingKey) !== String(currentKey));
  const preferred = choices.filter(c => program.weights[c.neighborhood.name]);
  // On continuation, stay in the current neighborhood when there is no
  // suitable next playlist. On startup, an available curated playlist can
  // still play even if today's preferred neighborhood has not been imported.
  const eligible = preferred.length ? preferred : currentKey ? choices.filter(c => c.neighborhood.family === current?.family) : choices;
  if (!eligible.length) return null;

  const weighted = eligible.map(c => ({
    ...c, weight: (program.weights[c.neighborhood.name] || 1) +
      (current?.family === c.neighborhood.family ? 2 : 0),
  }));
  const total = weighted.reduce((sum, c) => sum + c.weight, 0);
  let draw = Math.min(total - Number.EPSILON, Math.max(0, random() * total));
  for (const c of weighted) {
    if (draw < c.weight) return c.playlist;
    draw -= c.weight;
  }
  return weighted[weighted.length - 1].playlist;
}


const { choose } = require("./track-dj");
const fs = require("node:fs");

// Keep the full recording filename (including the edit/version) as the
// identity. An approximate artist/title match cannot establish video tempo.
function recordingKey(value) {
  return String(value || "").split(/[\\/]/).pop().normalize("NFKC").toLowerCase()
    .replace(/\.(?:mp4|m4v|mkv|mov|webm|avi)$/i, "").trim();
}

function readVideoProfiles(filename) {
  const index = new Map();
  const ambiguous = new Set();
  try {
    if (!fs.existsSync(filename)) return index;
    const rows = JSON.parse(fs.readFileSync(filename, "utf8"));
    for (const row of Array.isArray(rows) ? rows : []) {
      const key = recordingKey(row.file);
      if (!key || ambiguous.has(key)) continue;
      if (index.has(key)) { index.delete(key); ambiguous.add(key); continue; }
      index.set(key, row);
    }
  } catch (error) { console.warn("[video-programming] profile load failed:", error.message); }
  return index;
}

const ROLE_ENERGY = { slow: 1, smooth: 2, day: 3, nostalgia: 3, party: 4 };

function videoProfile(clip, profiles) {
  const identity = recordingKey(clip.fileName || clip.title);
  const verified = profiles.get(identity);
  const title = String(clip.fileName || clip.title || "").replace(/\.(?:mp4|m4v|mkv|mov|webm|avi)$/i, "");
  const separator = title.indexOf(" - ");
  const artist = (clip.artist || (separator > 0 ? title.slice(0, separator) : "")).trim().toLowerCase();
  const name = (separator > 0 ? title.slice(separator + 3) : clip.title || title)
    .replace(/\s*\((?:clean|dirty|explicit|radio edit)\)\s*$/i, "").trim().toLowerCase();
  const primary = neighborhoodForTitle(clip.playlistTitle);
  const names = new Set([primary?.name, ...(Array.isArray(verified?.neighborhoods) ?
    verified.neighborhoods.map(n => neighborhoodForTitle(n)?.name) : [])].filter(Boolean));
  const era = Number(verified?.era) || 0;
  if (names.has("Throwback Hits")) {
    if (era === 1990) names.add("90s Hits");
    if (era === 2000) names.add("2000s Hits");
  }
  if (names.has("Ultimate Slow Jams")) {
    if (era === 1990) names.add("90s Slow Jams");
    if (era === 2000) names.add("2000s Slow Jams");
    if (era >= 2010) names.add("2010–2026 Slow Jams");
  }
  const bpm = Number(verified?.bpm);
  return {
    key: String(clip.ratingKey), artist: artist || "unknown:" + clip.ratingKey,
    title: name, family: primary?.family || "unknown", primary: primary?.name || "",
    neighborhoods: [...names], era,
    energy: ROLE_ENERGY[primary?.family] || 0, bpm: bpm >= 40 && bpm <= 240 ? bpm : 0,
    genre: [], groove: [], mood: primary ? [primary.family] : [], rating: 0,
    clip,
  };
}

function tempoGap(a, b) {
  if (!a || !b) return null;
  // Half/double-time representations of the same rhythmic pulse are comparable.
  return Math.min(Math.abs(a-b)/a, Math.abs(a-b*2)/a, Math.abs(a-b/2)/a);
}

function videoAffinity(a, b, pivot = false, relaxed = false) {
  const same = a.primary && a.primary === b.primary;
  const shared = a.neighborhoods.some(n => b.neighborhoods.includes(n));
  const sameFamily = a.family !== "unknown" && a.family === b.family;
  const energyGap = a.energy && b.energy ? Math.abs(a.energy-b.energy) : 0;
  const bpmGap = tempoGap(a.bpm,b.bpm);
  if (energyGap > 1 || (bpmGap !== null && bpmGap > (relaxed && (same || sameFamily || shared) ? 0.35 : 0.18))) return null;
  if (!same && !shared && !sameFamily && (!a.energy || !b.energy || (!pivot && bpmGap === null) || (bpmGap !== null && bpmGap > 0.10))) return null;
  return (same ? (pivot ? 1 : 8) : 0) + (shared ? 4 : 0) + (sameFamily ? 4 : 0) +
    (bpmGap === null ? 0 : 5 - 20*bpmGap) - 2*energyGap + (pivot && !same ? 4 : 0);
}

// A song can occur in multiple playlists or as different clean/dirty edits.
function videoSongKey(clip) {
  const file = recordingKey(clip.fileName || clip.title);
  const separator = file.indexOf(" - ");
  if (separator < 0) return "";
  const artist = file.slice(0, separator).replace(/[^a-z0-9]+/g, " ").trim();
  const title = file.slice(separator + 3)
    .replace(/(?:\s*\((?:clean|dirty|explicit|club|request|radio edit|intro|intro clean|intro dirty)\))+\s*(?:-?\d+)?\s*$/gi, "")
    .replace(/[^a-z0-9]+/g, " ").trim();
  return artist && title ? artist + "|" + title : "";
}

function unplayedVideoClips(clips, records = {}, date = new Date(), catalog = clips) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
  const playedKeys = new Set();
  const playedSongs = new Set();
  for (const [key, entry] of Object.entries(records)) {
    if (!(entry.history || []).some(h => h.ts >= start && h.ts < end)) continue;
    playedKeys.add(String(key));
    const songKey = videoSongKey(entry);
    if (songKey) playedSongs.add(songKey);
  }
  for (const clip of catalog) {
    if (playedKeys.has(String(clip.ratingKey))) {
      const songKey = videoSongKey(clip);
      if (songKey) playedSongs.add(songKey);
    }
  }
  return clips.filter(clip => !playedKeys.has(String(clip.ratingKey)) && !playedSongs.has(videoSongKey(clip)));
}

async function chooseVideoTrack({ clips, current, history = [], profiles = new Map(), records = {},
  date = new Date(), skips = 0, skipThreshold = 2, pick, random = Math.random }) {
  const seed = videoProfile(current, profiles);
  const recent = history.map(clip => videoProfile(clip, profiles));
  const program = daypartForDate(date);
  const settled = recent.length >= 3 && recent.slice(-3).every(song => song.family === seed.family);
  const programFit = song => (program.weights[song.primary] || 0) * (settled ? 0.85 : 0.5);
  // Search all compatible unplayed candidates before considering repeats.
  // Preserve the same compatibility, strike and skip-pivot rules on fallback.
  const fresh = unplayedVideoClips(clips, records, date, [...clips, ...history, current]);
  const seenSongKeys = new Set([current, ...history.slice(-4)].map(videoSongKey).filter(Boolean));
  const freshDistinct = fresh.filter(clip => !seenSongKeys.has(videoSongKey(clip)));
  const pools = [freshDistinct, ...(freshDistinct.length < fresh.length ? [fresh] : []), ...(fresh.length < clips.length ? [clips] : [])];
  for (const pool of pools) {
    for (const relaxed of [false, true]) {
      const fitFor = (a,b) => {
        const fit = videoAffinity(a,b,skips >= skipThreshold,relaxed);
        if (fit === null) return null;
        return fit + (settled && a.primary !== b.primary && programFit(b) > programFit(a) ? 3 : 0);
      };
      // Overlapping Plex playlists must not give a recording duplicate lottery tickets.
      const candidates = new Map();
      for (const clip of pool) {
        if (!neighborhoodForTitle(clip.playlistTitle)) continue;
        const song = videoProfile(clip, profiles);
        const fit = fitFor(seed,song);
        if (fit === null) continue;
        const score = fit + programFit(song);
        const previous = candidates.get(song.key);
        if (!previous || score > previous.score) candidates.set(song.key, { song, score });
      }
      const options = {
        songs: [...candidates.values()].map(c => c.song), current: seed, history: recent,
        mode: program.label, hour: date.getHours(), records, skips, skipThreshold,
        fitFor, programFit, random,
      };
      // Recent artist spacing may relax, but same-day filtering remains intact
      // until compatible fresh choices have been exhausted.
      for (const limits of [{}, { historyLimit: 6, artistLimit: 1 }, {
        historyLimit: 0, artistLimit: 0, avoidCurrentArtist: false,
      }]) {
        if (skips >= skipThreshold) {
          const alternatives = options.songs.filter(song => song.primary !== seed.primary);
          const pivot = await choose({ ...options, ...limits, songs: alternatives }, pick);
          if (pivot) return { clip: pivot.song.clip, method: pivot.method };
        }
        const result = await choose({ ...options, ...limits }, pick);
        if (result) return { clip: result.song.clip, method: result.method };
      }
    }
  }
  return null;
}

module.exports = { neighborhoodForTitle, daypartForDate, chooseVideoPlaylist,
  readVideoProfiles, videoProfile, tempoGap, videoAffinity, videoSongKey, unplayedVideoClips, chooseVideoTrack };

