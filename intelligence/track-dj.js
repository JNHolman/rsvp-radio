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

const RADIO_REPEAT_WINDOW = 50;
function normalizeRadioRecent(values) {
  const keys = (Array.isArray(values) ? values : []).map(String).filter(key=>/^\d+$/.test(key));
  return [...new Set(keys.reverse())].reverse().slice(-RADIO_REPEAT_WINDOW);
}

function recordingIdentity(song) {
  const artist = normalize(song.artist).split(/\s+(?:feat\.?|ft\.?|featuring)\s+/)[0];
  const title = normalize(song.title).replace(/\s*[([](?:clean|dirty|explicit|radio edit|album version)[)\]]$/i,"").trim();
  return artist && title ? artist + "/" + title : "";
}

function recordingMatches(track,record) {
  const file = track.Media?.[0]?.Part?.[0]?.file || "";
  return !!(record && file.endsWith("/" + record.path) &&
    normalize(record.title) === normalize(track.title) && normalize(record.artist) === normalize(track.grandparentTitle));
}

function profile(track, pool, verified) {
  const key = String(track.ratingKey);
  let artist = normalize(track.originalTitle || track.grandparentTitle);
  const title = normalize(track.title);
  if (!/^\d+$/.test(key) || !title || track.type !== "track") return null;
  const record = verified.get(key);
  const matches = recordingMatches(track,record);
  const tags = matches ? record : {};
  if (!pool && matches && ["soul","rnb","rap","reggae"].includes(tags.family)) pool = {family:tags.family,era:Number(tags.era)||0};
  if (!pool || (!artist && !matches)) return null;
  if (!artist) artist = "unknown:" + key;
  const bpm = Number(tags.bpm);
  return {
    key, artist, title, family:pool.family, era:pool.era,
    displayTitle: String(track.title || "").trim(),
    album: String(track.parentTitle || "").trim(),
    albumThumb: String(track.parentThumb || track.thumb || "").trim(),
    genre:labels(track.Genre).filter(g => !["other","music","unknown"].includes(g)),
    mood:[...new Set([...labels(track.Mood), ...words(tags.mood)])],
    neighborhoods:(tags.neighborhoods || []).map(normalize),
    groove:[...new Set(words(tags.groove))],
    energy:Number(tags.energy) || 0,
    bpm:bpm >= 40 && bpm <= 240 ? bpm : 0,
    rating:Number(track.userRating) || 0,
  };
}

// The video library's poster may be a pool logo or a frame. Use the
// local music edition only when the artist, song and album are unambiguous.
function albumInfoFor(songs, artist, title, includeTitle = false) {
  const artistKey = value => normalize(value).replace(/\s+(?:feat\.?|ft\.?|featuring)\s+/g, ",")
    .replace(/\s*&\s*/g, ",").replace(/\s*,\s*/g, ",");
  const leadArtist = value => artistKey(value).split(",")[0];
  const titleKey = (value, lead) => {
    const key = normalize(value).replace(/(?:\s*[([](?:clean|dirty|explicit|radio edit|album version|request)[)\]])+$/i, "")
      .replace(/['’]/g, "").replace(/[?!]+$/, "").replace(/\s+/g, " ").trim();
    // This recording is commonly labeled with either spelling in DJ pools.
    return lead === "fat joe" && key === "whats love" ? "whats luv" : key;
  };
  const a = artistKey(artist), lead = leadArtist(artist), b = titleKey(title, lead);
  if (!a || !b) return null;
  const sameTitle = [...songs].filter(song => leadArtist(song.artist) === lead && titleKey(song.title, lead) === b && song.album);
  const exact = sameTitle.filter(song => artistKey(song.artist) === a);
  // Prefer the full credit. A lead-artist match can bridge omitted or extra
  // featured-artist tags, but cannot choose between conflicting album editions.
  const featureCredit = value => /\s+(?:feat\.?|ft\.?|featuring)\s+/i.test(value);
  const matching = exact.length ? exact : sameTitle.filter(song => featureCredit(artist) || featureCredit(song.artist));
  if (new Set(matching.map(song => normalize(song.album))).size !== 1) return null;
  const withArt = matching.filter(song => song.albumThumb);
  if (new Set(withArt.map(song => song.albumThumb)).size !== 1) return null;
  return { album: withArt[0].album, thumb: withArt[0].albumThumb,
    ...(includeTitle && withArt[0].displayTitle ? {title: withArt[0].displayTitle.replace(/(?:\s*[([](?:clean|dirty|explicit|radio edit|album version|request)[)\]])+$/i,"").trim()} : {}) };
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
  historyLimit = 24, artistLimit = 4, avoidCurrentArtist = true, skipThreshold = 2, date = new Date() }) {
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
    const lastPlayed=(stats.history||[]).filter(h=>["redemption","play","play_exiled"].includes(h.type)).at(-1)?.ts;
    const age=lastPlayed ? Math.max(0,date.getTime()-lastPlayed)/(24*60*60*1000) : 7;
    const familiar = Math.min(4,age) - 3*(age<1?1-age:0) + song.rating / 10;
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


const RADIO_LANES = {
  "slow jams":["lounge","soul sessions","bedroom / sensual"],
  "bedroom / sensual":["slow jams","lounge","soul sessions","blend / rap-r&b"],
  "lounge":["soul sessions","r&b day party","slow jams","bedroom / sensual","cookout / family reunion"],
  "soul sessions":["lounge","r&b day party","cookout / family reunion","funk","slow jams","southern soul / trail ride"],
  "r&b day party":["soul sessions","cookout / family reunion","r&b party / uptempo","blend / rap-r&b","lounge"],
  "cookout / family reunion":["soul sessions","r&b day party","funk","disco","throwback hits","southern soul / trail ride","r&b party / uptempo"],
  "funk":["soul sessions","cookout / family reunion","disco","golden age hip-hop"],
  "disco":["funk","cookout / family reunion","r&b party / uptempo"],
  "southern soul / trail ride":["soul sessions","cookout / family reunion","r&b day party"],
  "golden age hip-hop":["funk","throwback hits","blend / rap-r&b","party / club rap","street rap"],
  "throwback hits":["cookout / family reunion","golden age hip-hop","r&b day party","blend / rap-r&b"],
  "r&b party / uptempo":["r&b day party","blend / rap-r&b","game night","disco","cookout / family reunion"],
  "blend / rap-r&b":["r&b day party","r&b party / uptempo","game night","party / club rap","golden age hip-hop","bedroom / sensual"],
  "game night":["blend / rap-r&b","r&b party / uptempo","party / club rap","twerk","street rap"],
  "party / club rap":["game night","blend / rap-r&b","twerk","street rap","golden age hip-hop"],
  "twerk":["game night","party / club rap"],
  "street rap":["party / club rap","game night","golden age hip-hop","blend / rap-r&b"],
  "blues":["soul sessions","funk","southern soul / trail ride"],
};

const PROGRAMS = {
  morning:["lounge","soul sessions","slow jams","bedroom / sensual"],
  midday:["r&b day party","soul sessions","lounge","cookout / family reunion"],
  afternoon:["cookout / family reunion","r&b day party","throwback hits","r&b party / uptempo","funk","disco","southern soul / trail ride"],
  evening:["game night","party / club rap","r&b party / uptempo","blend / rap-r&b","twerk","street rap"],
  late:["slow jams","bedroom / sensual","lounge","soul sessions"],
};

function radioProgram(date, manualMode = "") {
  const minute = date.getHours()*60 + date.getMinutes();
  const manual = {lofi:"morning",lounge:"midday",rap:"evening",rnb:"late"}[manualMode];
  const name = manual || (minute < 240 || minute >= 1380 ? "late" : minute < 600 ? "morning" :
    minute < 840 ? "midday" : minute < 1020 ? "afternoon" : "evening");
  const weights = Object.fromEntries(PROGRAMS[name].map((lane,i) => [lane,Math.max(1,6-i)]));
  if (!manual && minute >= 990 && minute < 1020) {
    const fraction = (minute-990)/30;
    for (const lane of Object.keys(weights)) weights[lane] *= 1-fraction;
    for (const [i,lane] of PROGRAMS.evening.entries()) weights[lane] = (weights[lane] || 0) + Math.max(1,6-i)*fraction;
  }
  return weights;
}

function radioLane(song, held = "") {
  if (song.neighborhoods.includes(held) && RADIO_LANES[held]) return held;
  const order = Object.keys(RADIO_LANES).filter(n => n !== "throwback hits").concat("throwback hits");
  return order.find(n => song.neighborhoods.includes(n)) || "";
}

function laneDistance(from,to) {
  const visited = new Set([from]);
  let frontier = [from];
  for (let distance=0; frontier.length; distance++) {
    if (frontier.includes(to)) return distance;
    frontier = frontier.flatMap(lane => RADIO_LANES[lane] || []).filter(lane => {
      if (visited.has(lane)) return false;
      visited.add(lane);
      return true;
    });
  }
  return 99;
}

function radioBridge(a,b,relaxed = false) {
  const fit = affinity(a,b);
  if (fit !== null) return fit;
  const same = a.family === b.family;
  const energyGap = a.energy && b.energy ? Math.abs(a.energy-b.energy) : 0;
  const eraGap = a.era && b.era ? Math.abs(a.era-b.era)/10 : 0;
  const evidence = common(a.genre,b.genre) || common(a.mood,b.mood) || common(a.groove,b.groove);
  const tempo = tempoFit(a.bpm,b.bpm);
  if (energyGap > 1 || eraGap > (relaxed ? 2 : 1) || tempo < -2) return null;
  if (!same || (!relaxed && !evidence && !(a.bpm && b.bpm && tempo >= 1))) return null;
  return 3 + Number(evidence)*2 + tempo - energyGap - eraGap;
}

async function chooseRadio(options,pick) {
  const {current, lane:held, clean = 0, skippedLanes = [], date = new Date(), manual = false} = options;
  const protectedTracks = [...options.history,...(options.recentTracks || []),current];
  const protectedKeys = new Set([...protectedTracks.map(song=>song.key),...(options.recentKeys || [])].map(String));
  const identities = new Set(protectedTracks.map(recordingIdentity).filter(Boolean));
  const songs = [...options.songs].filter(song=>!protectedKeys.has(song.key) && !identities.has(recordingIdentity(song)));
  const lane = radioLane(current,held);
  const weights = radioProgram(date,manual ? options.mode : "");
  const destination = Object.keys(weights).sort((a,b) => weights[b]-weights[a])[0];
  const pivot = options.skips >= (options.skipThreshold ?? 2);
  const weight = name => weights[name] || 0;
  const programFit = song => 0.5 * Math.max(0,...song.neighborhoods.map(weight));
  const distance = name => laneDistance(name,destination);
  const lanes = (RADIO_LANES[lane] || []).filter(n => pivot ? !skippedLanes.includes(n) :
    distance(n) < distance(lane) || weight(n) > weight(lane));
  lanes.sort((a,b) => (weight(b)-2*distance(b))-(weight(a)-2*distance(a)));
  // Keep a chosen musical role for three accepted songs. Two recent skips may pivot earlier.
  const paths = (pivot || clean >= 3 || manual) ? lanes : [];
  const resultFor = async (target, candidates, fitFor, limits = {}) => {
    const result = await choose({...options,...limits,songs:candidates,programFit,fitFor},pick);
    return result && {...result,lane:target || radioLane(result.song,lane)};
  };
  for (const target of paths) {
    const candidates = songs.filter(song => song.neighborhoods.includes(target) &&
      (!pivot || !song.neighborhoods.includes(lane)));
    const result = await resultFor(target,candidates,(a,b) => {
      if (a.bpm && b.bpm && tempoFit(a.bpm,b.bpm) < 0) return null;
      return radioBridge(a,b);
    });
    if (result) return result;
  }
  const inside = lane ? songs.filter(song => song.neighborhoods.includes(lane)) : songs;
  for (const limits of [{},{historyLimit:6,artistLimit:1},{historyLimit:0,artistLimit:0,avoidCurrentArtist:false}]) {
    const result = await resultFor(lane,inside,affinity,limits);
    if (result) return result;
  }
  // If the current lane is exhausted, only use musically compatible adjacent
  // roles. Artist spacing may relax, but the recent-recording exclusion never does.
  const adjacent = RADIO_LANES[lane] || [];
  const fallback = lane ? songs.filter(song => common(song.neighborhoods,current.neighborhoods) ||
    common(song.neighborhoods,adjacent)) : songs;
  for (const limits of [{},{historyLimit:6,artistLimit:1},{historyLimit:0,artistLimit:0,avoidCurrentArtist:false}]) {
    const result = await resultFor("",fallback,(a,b) => radioBridge(a,b,!lane),limits);
    if (result) return result;
  }
  return null;
}

module.exports = { source, profile, albumInfoFor, affinity, shortlist, choose, chooseRadio, radioProgram, radioLane, recordingMatches, radioLanes:Object.keys(RADIO_LANES), normalizeRadioRecent, RADIO_REPEAT_WINDOW };
