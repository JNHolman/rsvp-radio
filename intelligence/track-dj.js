"use strict";

const normalize = value => String(value || "").normalize("NFKC").trim().toLowerCase();
const words = value => normalize(value).split(/[\s,;|/-]+/).filter(word => word.length > 2);
const labels = (rows = []) => rows.map(row => normalize(row.tag)).filter(Boolean);
const common = (a,b) => a.some(value => b.includes(value));
const overlap = (a,b) => a.filter(value => b.includes(value)).length;

function source(title) {
  const name = normalize(title).replace(/\s+/g,"").replace("2020/2026","2020s");
  if (name === "reggae") return { family:"reggae", era:0 };
  const match = /^(70|80|90|2000|2010|2020)s(funksoul|r&b|hiphop|hiphip)$/.exec(name);
  if (!match) return null;
  const era = Number(match[1]);
  const family = match[2].startsWith("hip") ? "rap" : match[2] === "funksoul" ? "soul" : "rnb";
  return { family, era: era < 100 ? era + 1900 : era };
}

function profile(track, pool, verified) {
  const key = String(track.ratingKey);
  const artist = normalize(track.originalTitle || track.grandparentTitle);
  const title = normalize(track.title);
  if (!/^\d+$/.test(key) || !title || !artist || track.type !== "track") return null;
  const path = track.Media?.[0]?.Part?.[0]?.file || "";
  const record = verified.get(key);
  const matches = record && path.endsWith("/" + record.path) &&
    normalize(record.title) === title && normalize(record.artist) === normalize(track.grandparentTitle);
  const tags = matches ? record : {};
  const bpm = Number(tags.bpm);
  return {
    key, artist, title, family:pool.family, era:pool.era,
    genre:labels(track.Genre).filter(g => !["other","music","unknown"].includes(g)),
    mood:[...new Set([...labels(track.Mood), ...words(tags.mood)])],
    neighborhoods:(tags.neighborhoods || []).map(normalize),
    groove:[...new Set(words(tags.groove))],
    energy:Number(tags.energy) || 0,
    bpm:bpm >= 40 && bpm <= 240 ? bpm : 0,
    rating:Number(track.userRating) || 0,
  };
}

function daypartFit(song, mode, hour) {
  const vibe = song.neighborhoods;
  switch (mode) {
    case "rap":
      return Number(song.family === "rap") + Number(song.energy >= 4);
    case "rnb": {
      const late = hour >= 0 && hour < 4;
      const fit = late ? ["slow jams","bedroom / sensual"] : ["bedroom / sensual","r&b party / uptempo","r&b day party"];
      return Number(song.family === "rnb") + Number(common(vibe,fit));
    }
    case "lofi":
      return Number(song.energy > 0 && song.energy <= 2) + Number(vibe.includes("lounge"));
    default:
      return Number(["soul","rnb"].includes(song.family)) + Number(common(vibe,["lounge","soul sessions","r&b day party"]));
  }
}

function tempoFit(a,b) {
  if (!(a >= 40 && a <= 240 && b >= 40 && b <= 240)) return 0;
  const ratio = Math.max(a,b) / Math.min(a,b);
  const gap = Math.min(ratio - 1, Math.max(ratio / 2, 2 / ratio) - 1);
  return Math.max(-4, 4 - 32 * gap);
}

function affinity(a,b) {
  const shared = overlap(a.neighborhoods,b.neighborhoods);
  const specific = a.neighborhoods.some(n => n !== "throwback hits" && b.neighborhoods.includes(n));
  const genres = common(a.genre,b.genre);
  const groove = overlap(a.groove,b.groove);
  const mood = Math.min(2,overlap(a.mood,b.mood));
  const gap = a.era && b.era ? Math.abs(a.era-b.era)/10 : 0;
  const jump = a.energy && b.energy ? Math.abs(a.energy-b.energy) : 0;
  const same = a.family === b.family;
  if (jump > 1 || (gap > 1 && !(specific && (groove || mood)))) return null;
  if (!same && !specific && !(groove && (genres || mood))) return null;
  if (a.neighborhoods.length && b.neighborhoods.length && !specific && !groove && !mood) return null;
  return 3 * Number(same) + 6 * Number(specific) + Math.min(2,shared) +
    3 * Number(genres) + 2 * Math.min(2,groove) + mood - 2 * jump - 2 * gap + tempoFit(a.bpm,b.bpm);
}

function shortlist({ songs, current, history, mode, hour, records, skips, random = Math.random,
  fitFor = affinity, programFit = song => daypartFit(song,mode,hour),
  historyLimit = 24, artistLimit = 4, avoidCurrentArtist = true, skipThreshold = 2 }) {
  const recent = historyLimit ? history.slice(-historyLimit) : [];
  const artists = new Set([...(artistLimit ? recent.slice(-artistLimit) : []), ...(avoidCurrentArtist ? [current] : [])].map(t => t.artist));
  const blocked = new Set([...recent,current].map(t => t.key));
  const steady = recent.slice(-4).filter(t => t.family === current.family).length;
  const ranked = [];
  for (const song of songs) {
    if (blocked.has(song.key) || artists.has(song.artist) ||
        (current.artist === song.artist && current.title === song.title) ||
        recent.some(t => t.artist === song.artist && t.title === song.title)) continue;
    const stats = records[song.key] || {};
    if (stats.strikes >= 5) continue;
    const fit = fitFor(current,song);
    if (fit === null) continue;
    const continuity = history.slice(-3).filter(t => common(t.neighborhoods,song.neighborhoods)).length;
    const penalty = 3 * (stats.strikes || 0) + (stats.softStrikes || 0);
    const familiar = Math.min(2,Math.log1p(stats.plays || 0)) + song.rating / 10;
    const pivot = skips >= skipThreshold && history.slice(-2).every(t => !common(t.neighborhoods,song.neighborhoods));
    const bridge = song.family !== current.family && steady >= 3 && programFit(song) > programFit(current);
    const score = fit + programFit(song) + (bridge ? 3 : 0) + familiar - penalty +
      (skips >= skipThreshold ? (pivot ? 3 : -continuity) : continuity) + 4 * random();
    ranked.push({ song, score, fit, penalty });
  }
  ranked.sort((a,b) => b.score - a.score);
  return ranked.filter(row => row.score >= ranked[0].score - 4).slice(0,6);
}

async function choose(options, pick) {
  const rows = shortlist(options);
  if (!rows.length) return null;
  const fallback = { song:rows[0].song, method:"local" };
  if (!pick || rows.length === 1 || options.skips < (options.skipThreshold ?? 2)) return fallback;
  // The model receives anonymous musical features, never media paths or listener identifiers.
  const features = song => ({
    era:song.era, family:song.family, neighborhoods:song.neighborhoods,
    energy:song.energy || null, ...(song.bpm ? { bpm:song.bpm } : {}), mood:song.mood.slice(0,6), groove:song.groove.slice(0,6),
  });
  const candidates = rows.map(({song, fit, penalty},i) => ({
    id:String(i+1), ...features(song), fit, penalty,
  }));
  try {
    const choice = await pick({ mode:options.mode, skipCount:options.skips, current:features(options.current),
      recent:options.history.slice(-3).map(features), candidates });
    const i = candidates.findIndex(row => row.id === choice);
    if (i >= 0) return { song:rows[i].song, method:"model" };
  } catch { /* A failed model request must not empty a playable queue. */ }
  return fallback;
}

module.exports = { source, profile, affinity, shortlist, choose };
