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
  { start: 0, label: "Ultimate Slow Jams", weights: {
    "Ultimate Slow Jams": 6, "90s Slow Jams": 5, "2000s Slow Jams": 5, "2010–2026 Slow Jams": 5, "Bedroom / Sensual": 3,
  } },
  { start: 2, label: "Bedroom / Sensual", weights: {
    "Bedroom / Sensual": 6, "Ultimate Slow Jams": 4, "90s Slow Jams": 3, "2000s Slow Jams": 3, "2010–2026 Slow Jams": 3,
  } },
  { start: 4, label: "Lounge", weights: { "Lounge": 6, "Soul Sessions": 4, "Grown & Smooth": 3 } },
  { start: 6, label: "Soul Sessions", weights: { "Soul Sessions": 6, "Lounge": 4, "Grown & Smooth": 4 } },
  { start: 8, label: "Grown & Smooth", weights: { "Grown & Smooth": 6, "Soul Sessions": 4, "Lounge": 3 } },
  { start: 10, label: "R&B Day Party", weights: { "R&B Day Party": 6, "Cookout Hits": 4, "R&B Party / Uptempo": 3, "Soul Sessions": 2 } },
  { start: 12, label: "Cookout", weights: { "Cookout Hits": 6, "R&B Day Party": 4, "Funk / Disco": 4, "Southern Soul / Trail Ride": 3, "Grown & Smooth": 2 } },
  { start: 14, label: "Throwbacks", weights: { "Throwback Hits": 6, "90s Hits": 5, "2000s Hits": 5, "Golden Age Hip-Hop": 3, "Cookout Hits": 2 } },
  { start: 16, label: "Club / Party Rap", weights: { "Party / Club Rap": 6, "Game Night": 5, "Twerk": 4, "Street Rap": 3, "Blend / Rap-R&B": 2 } },
  { start: 18, label: "Game Night", weights: { "Game Night": 6, "Party / Club Rap": 5, "Blend / Rap-R&B": 4, "R&B Party / Uptempo": 3, "Twerk": 2 } },
  { start: 20, label: "R&B Party / Uptempo", weights: { "R&B Party / Uptempo": 6, "R&B Day Party": 4, "Blend / Rap-R&B": 4 } },
  { start: 22, label: "Late Evening Jams", weights: { "Blend / Rap-R&B": 6, "R&B Day Party": 4, "Soul Sessions": 4, "Ultimate Slow Jams": 3, "Bedroom / Sensual": 2, "2010–2026 Slow Jams": 3, "2000s Slow Jams": 3, "90s Slow Jams": 3 } },
];

// The two-hour labels are direction cues inside four broader arcs, not
// exclusive playlists. All neighborhoods within an arc remain available;
// the local hour slowly changes which ones are preferred.
function daypartForDate(date = new Date()) {
  const hour = date.getHours();
  const hint = DAYPARTS.findLast(p => hour >= p.start) || DAYPARTS[0];
  const phase = hour >= 4 && hour < 10 ? 4 : hour >= 10 && hour < 16 ? 10 : hour >= 16 && hour < 22 ? 16 : 22;
  const weights = phase === 4 ? {"Lounge":3,"Soul Sessions":4,"Grown & Smooth":3} :
    phase === 10 ? {"R&B Day Party":5,"Cookout Hits":4,"Funk / Disco":2,"Southern Soul / Trail Ride":1,
      "Throwback Hits":3,"90s Hits":2,"2000s Hits":2,"Golden Age Hip-Hop":1,"R&B Party / Uptempo":2,"Soul Sessions":2,"Grown & Smooth":2} :
    phase === 16 ? {"R&B Party / Uptempo":4,"Blend / Rap-R&B":5,"Game Night":5,"Party / Club Rap":4,"Twerk":2,"Street Rap":2,
      "Throwback Hits":2,"R&B Day Party":2} :
    hour >= 22 ? {"Blend / Rap-R&B":3,"Soul Sessions":4,"R&B Day Party":2,"R&B Party / Uptempo":2,"Grown & Smooth":3,"Ultimate Slow Jams":4,
      "90s Slow Jams":3,"2000s Slow Jams":3,"2010–2026 Slow Jams":3,"Bedroom / Sensual":2} :
      {"Ultimate Slow Jams":5,"90s Slow Jams":4,"2000s Slow Jams":4,"2010–2026 Slow Jams":4,"Bedroom / Sensual":3};
  for (const [n,weight] of Object.entries(hint.weights)) if (Object.hasOwn(weights,n)) weights[n] += weight * .5;
  return {...hint, phase, weights};
}

function videoProgramKey(state, date = new Date()) {
  if (state.manualUntil > date.getTime() && state.manualTitle) return "manual:" + state.manualUntil + ":" + state.manualTitle;
  return "clock:" + daypartForDate(date).phase + (date.getHours() >= 20 && date.getHours() < 22 ? ":cooling" : date.getHours() < 4 ? ":after-midnight" : "");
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
const VIDEO_SET_MIN = 10;
const VIDEO_SET_TARGET_MAX = 15;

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
  const taggedEnergy=Number(verified?.energy)||Number(verified?.estimatedEnergy)||0;
  const tagFamilies=(verified?.neighborhoods || []).map(n=>ROLE_ENERGY[neighborhoodForTitle(n)?.family]||0).filter(Boolean).sort((a,b)=>a-b);
  const proxy=tagFamilies.length ? tagFamilies[Math.floor((tagFamilies.length-1)/2)] : (ROLE_ENERGY[primary?.family]||0);
  const terms=(value)=>String(value||"").toLowerCase().split(/[^a-z0-9]+/).filter(t=>t.length>2&&!["and","the","with","rnb","pop","rap","hip","hop","music"].includes(t));
  return {
    key: String(clip.ratingKey), artist: artist || "unknown:" + clip.ratingKey,
    title: name, family: primary?.family || "unknown", primary: primary?.name || "",
    neighborhoods: [...names], era,
    energy: taggedEnergy || proxy, energyConfidence: Number(verified?.energyConfidence) || 0, energySource: taggedEnergy ? (verified?.energySource || "matched-radio") : "curated-proxy", rhythm:verified?.rhythm||[], feltBpm:Number(verified?.feltBpm)||0, bpm: bpm >= 40 && bpm <= 240 ? bpm : 0,
    genre: verified?.genre === "R&B" ? ["rnb"] : /Hip-Hop|Rap/i.test(verified?.genre || "") ? ["rap"] : [], groove: [...new Set(terms(verified?.groove))], mood: [...new Set(terms(verified?.mood))], rating: 0,
    clip,
  };
}

function tempoGap(a, b) {
  if (!a || !b) return null;
  // Half/double-time representations of the same rhythmic pulse are comparable.
  return Math.min(Math.abs(a-b)/a, Math.abs(a-b*2)/a, Math.abs(a-b/2)/a);
}

function videoAffinity(a, b, pivot = false, relaxed = false, bridgeGenre = false) {
  const same = a.primary && a.primary === b.primary;
  const shared = a.neighborhoods.some(n => b.neighborhoods.includes(n));
  const sameFamily = a.family !== "unknown" && a.family === b.family;
  // Different genre lanes may meet only in the explicit blend pocket or
  // a clock-boundary fallback. A mixed-era playlist alone is not a bridge.
  if (a.genre?.length && b.genre?.length && a.genre[0] !== b.genre[0] &&
      a.primary !== "Blend / Rap-R&B" && b.primary !== "Blend / Rap-R&B") {
    const eraDistance = a.era && b.era ? Math.abs(a.era-b.era) : 0;
    const gap = tempoGap(a.bpm,b.bpm);
    if (!bridgeGenre || (!same && !shared && !sameFamily) || eraDistance > 20 || gap === null || gap > .18) return null;
  }
  const energyGap = a.energy && b.energy ? Math.abs(a.energy-b.energy) : 0;
  const eraGap = a.era && b.era ? Math.min(6, Math.abs(a.era-b.era)/10 * 1.5) : 0;
  const bpmGap = tempoGap(a.bpm,b.bpm);
  const trusted=s=>(["matched-radio","user-editorial"].includes(s.energySource) || (s.energySource === "acoustic-estimate" && s.energyConfidence >= .75));
  if ((energyGap > 1 && trusted(a) && trusted(b)) || (bpmGap !== null && bpmGap > (relaxed && (same || sameFamily || shared) ? 0.35 : 0.18))) return null;
  if (!same && !shared && !sameFamily && (!a.energy || !b.energy || (!pivot && bpmGap === null) || (bpmGap !== null && bpmGap > 0.10))) return null;
  const overlap=(x,y)=>x.filter(t=>y.includes(t)).length;
  const rhythmGap=a.rhythm?.length===13&&b.rhythm?.length===13?Math.sqrt(a.rhythm.reduce((sum,x,i)=>sum+(x-b.rhythm[i])**2,0)/13):null;
  const rhythmFit=rhythmGap===null?0:Math.max(-2,4-3*rhythmGap);
  const feltGap=a.feltBpm&&b.feltBpm?Math.abs(a.feltBpm-b.feltBpm)/Math.max(a.feltBpm,b.feltBpm):0;
  return rhythmFit-4*feltGap + (same ? 1 : 0) + (shared ? 2 : 0) + (sameFamily ? 2 : 0) +
    (bpmGap === null ? 0 : 10 - 45*bpmGap) + 2*Math.min(3,overlap(a.groove||[],b.groove||[])) +
    Math.min(3,overlap(a.mood||[],b.mood||[])) - (trusted(a)&&trusted(b)?3:1)*energyGap -
    eraGap/2 + (pivot&&!same?2:0);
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
  const end = date.getTime()+1;
  const start = end - 24*60*60*1000;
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

// Directional bridges for the daily arc. Within a neighborhood the selector
// still considers tempo, era, artist spacing and fresh recordings. A bridge
// is the next compatible step, not a separately timed micro-block.
function scheduledBridge(program, seed, pocketLength, date) {
  const h=date.getHours(), m=date.getMinutes(), n=seed.primary;
  const mature=pocketLength>=VIDEO_SET_MIN;
  const smooth=["Lounge","Soul Sessions","Grown & Smooth"];
  const slow=["Ultimate Slow Jams","90s Slow Jams","2000s Slow Jams","2010–2026 Slow Jams","Bedroom / Sensual"];
  const rapParty=["Party / Club Rap","Game Night","Street Rap","Twerk","Golden Age Hip-Hop","Throwback Hits","90s Hits","2000s Hits"];
  if(program.phase===4 && seed.family==="slow") return ["Lounge","Soul Sessions"];
  if(program.phase===10 && smooth.includes(n) && (mature || h>10 || m>=30)) return ["R&B Day Party","Cookout Hits"];
  if(program.phase===16 && h<18 && (seed.family==="day"||seed.family==="nostalgia"||seed.family==="smooth") && n!=="Blend / Rap-R&B")
    return ["Blend / Rap-R&B"];
  // The evening peak ends by stepping down through crossover first, then
  // uptempo R&B, then groove-based R&B; don't climb back into rap once cooled.
  if(program.phase===16 && h>=20) {
    if(rapParty.includes(n)) return mature||h>=21 ? ["Blend / Rap-R&B"] : [n,"Blend / Rap-R&B"];
    if(n==="Blend / Rap-R&B") return mature||(h===21&&m>=30&&pocketLength>=5) ? ["R&B Party / Uptempo"] : [n];
    if(n==="R&B Party / Uptempo") return mature ? ["R&B Day Party"] : [n];
    if(n==="R&B Day Party") return [n];
    if(smooth.includes(n)) return [n,"R&B Day Party"];
  }
  if(program.phase===22) {
    if(slow.includes(n)) return slow;
    // 22–midnight cools in sensible steps. After midnight a cold start or
    // expired event override uses only R&B bridge tracks, never straight rap.
    const afterMidnight=h<4;
    if(rapParty.includes(n)) return ["Blend / Rap-R&B"];
    if(n==="Blend / Rap-R&B") return mature||afterMidnight||(h===23&&pocketLength>=5)||(h===22&&m>=30&&pocketLength>=5) ? ["R&B Party / Uptempo"] : [n];
    if(n==="R&B Party / Uptempo") return mature||afterMidnight||(h===23&&pocketLength>=5) ? ["R&B Day Party"] : [n];
    if(n==="R&B Day Party") return pocketLength>=4||afterMidnight ? ["Soul Sessions","Grown & Smooth"] : [n];
    if(smooth.includes(n)) return mature||afterMidnight||(h===23&&m>=40&&pocketLength>=4) ? slow : smooth;
    return afterMidnight ? slow : ["R&B Day Party","Soul Sessions"];
  }
  return [];
}


function slowRecording(song) {
  return song.energy > 0 && song.energy <= 2 && song.neighborhoods.some(n =>
    ["90s Slow Jams","2000s Slow Jams","2010–2026 Slow Jams","Ultimate Slow Jams","Bedroom / Sensual"].includes(n));
}
function videoStage(song) {
  if (song.family === "slow" || slowRecording(song)) return 5;
  if (song.family === "smooth" || song.primary === "Soul Sessions") return 4;
  if (song.primary === "R&B Day Party") return 3;
  if (song.primary === "R&B Party / Uptempo") return 2;
  if (song.primary === "Blend / Rap-R&B") return 1;
  return 0;
}
// Recording character is invariant across overlapping playlist memberships.
// Clock eligibility must survive every pool and boundary fallback.
// Profile eras are recording decades. Missing evidence cannot qualify overnight.
function videoEraEligible(era, date) {
  const hour = date.getHours();
  return (hour >= 4 && hour < 22) || (Number.isInteger(era) && era >= 1990 && era <= date.getFullYear());
}

function videoProfilesEligible(song, seed, date, manualTitle = "") {
  if (neighborhoodForTitle(manualTitle)) return true;
  if (!videoEraEligible(song.era, date)) return false;
  const phase = daypartForDate(date).phase, h = date.getHours();
  if (phase === 16 && (song.family === "slow" || slowRecording(song))) return false;
  if (phase === 22 || (phase === 16 && h >= 20)) {
    const from = phase === 16 ? Math.min(3,videoStage(seed)) : videoStage(seed);
    const to = videoStage(song);
    if (from > 0 && to < from) return false;
    if (to > from + 1) return false;
  }
  return true;
}

function videoQueueEligible(clip, current, profiles, date, manualTitle = "") {
  return videoProfilesEligible(videoProfile(clip,profiles),videoProfile(current,profiles),date,manualTitle);
}

async function chooseVideoTrack({ clips, current, history = [], profiles = new Map(), records = {},
  date = new Date(), skips = 0, skipThreshold = 2, pick, random = Math.random, respectProgram = false, manualTitle = "" }) {
  const profileCache = new Map();
  const profileFor = clip => {
    if (!profileCache.has(clip)) profileCache.set(clip,videoProfile(clip,profiles));
    return profileCache.get(clip);
  };
  const seed = profileFor(current);
  const recent = history.map(clip => profileFor(clip));
  const program = daypartForDate(date);
  const settled = recent.length >= 3 && recent.slice(-3).every(song => song.family === seed.family);
  const override = neighborhoodForTitle(manualTitle);
  const programFit = song => override ? (song.primary === override.name ? 5 : song.family === override.family ? 2 : 0) :
    (program.weights[song.primary] || 0) * (settled ? 0.85 : 0.5);
  const inProgram = clip => !!program.weights[neighborhoodForTitle(clip.playlistTitle)?.name];
  // Program selection is a gate, not a score. Explicit manual sessions retain
  // the seeded musical flow. If a block has no usable catalog, continue safely.
  let previousPocketLength=1;
  for(let i=recent.length-1;i>=0&&recent[i].primary===seed.primary;i--) previousPocketLength++;
  const route = respectProgram && !override && skips<skipThreshold ? scheduledBridge(program,seed,previousPocketLength,date) : [];
  const lateRecovery = program.phase===22 && date.getHours()<4 && seed.family!=="slow";
  const eligible = c => !respectProgram || !!override || videoProfilesEligible(profileFor(c),seed,date);
  const preferred = respectProgram && !override ? clips.filter(c=>(inProgram(c) ||
    (lateRecovery && route.includes(neighborhoodForTitle(c.playlistTitle)?.name) && profileFor(c).genre[0]==="rnb")) && eligible(c)) : [];
  const usable = pool => pool.some(c => String(c.ratingKey) !== seed.key && (records[c.ratingKey]?.strikes || 0) < 5);
  const manualPool = override ? clips.filter(c => {
    const n = neighborhoodForTitle(c.playlistTitle);
    return n && n.mode === override.mode && n.family === override.family;
  }) : [];
  const allowed = usable(manualPool) ? manualPool : usable(preferred) ? preferred : clips.filter(eligible);
  const strictProgram = allowed === preferred && !override;
  // The current pocket includes played and already-planned clips, so Up Next
  // cannot switch prematurely just because one song has not finished yet.
  let pocketLength = 1;
  for (let i = recent.length - 1; i >= 0 && recent[i].primary === seed.primary; i--) pocketLength++;
  const scheduledPocket = strictProgram && inProgram(current) && !!seed.primary;
  const skipPivot = skips >= skipThreshold;
  const holdPocket = scheduledPocket && pocketLength < VIDEO_SET_MIN && !skipPivot;
  const rotatePocket = scheduledPocket && pocketLength >= VIDEO_SET_MIN;
  const shouldPivot = skipPivot || rotatePocket;
  // Prefer a coherent run of 10–15 videos. A fresh compatible recording in
  // another pocket beats repeating one just to satisfy the set length. After
  // 15, try a relaxed bridge before continuing; never force an incompatible one.
  // Use the played AND planned sequence, not just the current playlist.
  // Visit a compatible third neighborhood before returning to the last one.
  const visited = new Set([seed.primary]);
  for (let i = recent.length - 1; i >= 0 && visited.size < 2; i--) {
    if (recent[i].primary) visited.add(recent[i].primary);
  }
  const normal = [[false, "all"], [true, "all"]];
  const attempts = holdPocket ? [[false, "same"], [true, "same"], [false, "all"], [true, "all"]] :
    shouldPivot && (skipPivot || pocketLength >= VIDEO_SET_TARGET_MAX)
      ? [[false, "new"], [true, "new"], [false, "other"], [true, "other"], ...normal]
      : shouldPivot ? [[false, "new"], [false, "other"], [false, "all"], [true, "new"], [true, "other"], [true, "all"]] : normal;
  if (strictProgram) attempts.push(["boundary", "all"]);
  // Search all compatible unplayed candidates before considering repeats.
  // Preserve the same compatibility, strike and skip-pivot rules on fallback.
  const fresh = unplayedVideoClips(allowed, records, date, [...clips, ...history, current]);
  const seenSongKeys = new Set([current, ...history.slice(-4)].map(videoSongKey).filter(Boolean));
  const freshDistinct = fresh.filter(clip => !seenSongKeys.has(videoSongKey(clip)));
  // Guide the genre and era over a listening window, not playlist by playlist.
  // An explicit event override bypasses these clock constraints.
  const startDate = new Date(date.getFullYear(),date.getMonth(),date.getDate(),program.phase);
  if (program.phase===22 && date.getHours()<4) startDate.setDate(startDate.getDate()-1);
  const phaseStart = startDate.getTime();
  const phaseRecent = recent.filter(v=>{
    const lastEvent=records[v.key]?.history?.at(-1)?.ts;
    return !lastEvent || lastEvent>=phaseStart;
  });
  const sequence = [...phaseRecent,seed];
  const last = sequence.slice(-12);
  const tail = predicate => { let n=0; for(let i=sequence.length-1;i>=0&&predicate(sequence[i]);i--) n++; return n; };
  const isRap = v => v.genre?.[0] === "rap";
  const isRnb = v => v.genre?.[0] === "rnb";
  let desiredGenre = "", desiredEra = false, requireNewer = false, requireVintage = false, requireModern = false, returnDayCore = false;
  const nostalgia = v => ["Throwback Hits","90s Hits","2000s Hits","Golden Age Hip-Hop"].includes(v.primary);
  const hasGenre = !!seed.genre?.length && last.some(v=>v.genre?.length);
  if (strictProgram && !override && hasGenre) {
    const rap = last.filter(isRap).length, rapRun = tail(isRap), rnbRun = tail(isRnb);
    if (program.phase === 10) {
      // Daytime is R&B-led with a genuinely selective hip-hop bridge.
      const hour=date.getHours();
      const rapMax=hour<12?3:4;
      returnDayCore = tail(nostalgia)>=12;
      if (returnDayCore || rapRun >= rapMax || (last.length >= 8 && rap >= (hour<12?3:4))) desiredGenre = "rnb";
      else if ((nostalgia(seed)||pocketLength>=VIDEO_SET_MIN) &&
          (rnbRun >= (hour<12?10:hour<14?9:7) || (last.length >= 10 && rap < (hour<12?1:2)))) desiredGenre = "rap";
      requireVintage = hour>=12&&hour<14 && !nostalgia(seed) && desiredGenre!=="rap" &&
        last.length>=6 && last.filter(v=>v.era>0&&v.era<=1980).length===0 && seed.era>=1980&&seed.era<=2000;
    } else if (program.phase === 16) {
      const hour=date.getHours(),rapMax=hour<18?6:hour<20?8:5;
      if (rapRun >= rapMax || (last.length >= 9 && rap >= rapMax)) desiredGenre = "rnb";
      else if (hour < 20 && (rnbRun >= (hour<18?7:6) || (last.length >= 10 && rap < (hour<18?3:4)))) desiredGenre = "rap";
      requireModern = hour>=18 && last.length>=8 && last.filter(v=>v.era>=2010).length<2 && seed.era>=1990;
    } else if (program.phase === 22 && date.getHours() >= 22) {
      if (rapRun >= 2 || rap >= 3 || date.getHours() === 23) desiredGenre = "rnb";
    }
    // Avoid a long vintage-only run or a whole run stranded in one decade.
    requireNewer = tail(v=>v.era>0&&v.era<=1980)>=6;
    desiredEra = !!seed.era && tail(v=>v.era===seed.era)>=9;
  }
  const meetsGenre = clip => !desiredGenre || profileFor(clip).genre[0]===desiredGenre;
  const meetsEra = clip => {
    const v=profileFor(clip);
    return (!requireNewer || v.era>=1990) && (!requireVintage || (v.era>=1970&&v.era<=1980)) && (!requireModern||v.era>=2010) && (!desiredEra || (v.era && v.era!==seed.era)) &&
      (!(requireNewer||desiredEra||requireVintage||requireModern) || !seed.era || Math.abs(v.era-seed.era)<=20);
  };
  const pools = [];
  const cooling = program.phase===22 || (program.phase===16&&date.getHours()>=20);
  const routeGenre = cooling && route.length && !route.every(n=>["Party / Club Rap","Game Night","Twerk","Street Rap"].includes(n)) ? "rnb" : "";
  const routeMatches = c => {
    const v=profileFor(c);
    return route.includes(v.primary) && (!routeGenre || !v.genre.length || v.genre[0]===routeGenre);
  };
  // The strongest preference is a fresh and compatible recording. Relax the
  // desired decade before genre limits; never repeat just to satisfy a quota.
  for (const pool of [freshDistinct, ...(freshDistinct.length < fresh.length ? [fresh] : []), ...(fresh.length < allowed.length ? [allowed] : [])]) {
    if (route.length && strictProgram) {
      const routed=pool.filter(routeMatches);
      const balanced=routed.filter(c=>meetsEra(c)&&(!desiredGenre||routeGenre||meetsGenre(c)));
      if(balanced.length) pools.push(balanced);
      if(routed.length>balanced.length) pools.push(routed);
    }
    if (desiredGenre || desiredEra || requireNewer || requireVintage || requireModern || returnDayCore) {
      const core = c => !returnDayCore || !nostalgia(profileFor(c));
      const both=pool.filter(c=>core(c)&&meetsGenre(c)&&meetsEra(c));
      const genreOnly=pool.filter(c=>core(c)&&meetsGenre(c));
      if(both.length) pools.push(both);
      if(genreOnly.length>both.length) pools.push(genreOnly);
    }
    pools.push(pool);
  }
  for (const pool of pools) {
    for (const [relaxed, pocket] of attempts) {
      const fitFor = (a,b) => {
        const fit = videoAffinity(a,b,shouldPivot,!!relaxed,strictProgram && (!!desiredGenre || !!route.length));
        // If no tempo-compatible record can land in the scheduled block,
        // prefer the closest eligible program record instead of hours of drift.
        if (fit === null && relaxed !== "boundary") return null;
        const measured = s => ["matched-radio","user-editorial"].includes(s.energySource) || (s.energySource === "acoustic-estimate" && s.energyConfidence >= .75);
        if (fit === null && measured(a) && measured(b) && Math.abs(a.energy-b.energy)>1) return null;
        const bridge = fit === null ? -3 - 2 * Math.abs(a.energy-b.energy) - 10*(tempoGap(a.bpm,b.bpm) || 0) : fit;
        return bridge + (holdPocket && a.primary===b.primary ? 6 : 0) + (settled && a.primary !== b.primary && programFit(b) > programFit(a) ? 2 : 0);
      };
      // Overlapping Plex playlists must not give a recording duplicate lottery tickets.
      const candidates = new Map();
      for (const clip of pool) {
        if (!neighborhoodForTitle(clip.playlistTitle)) continue;
        const song = profileFor(clip);
        if ((pocket === "same" && song.primary !== seed.primary) ||
            (pocket === "other" && song.primary === seed.primary) ||
            (pocket === "new" && visited.has(song.primary))) continue;
        const fit = fitFor(seed,song);
        if (fit === null) continue;
        const score = fit + programFit(song);
        const previous = candidates.get(song.key);
        if (!previous || score > previous.score) candidates.set(song.key, { song, score });
      }
      const options = {
        songs: [...candidates.values()].map(c => c.song), current: seed, history: recent,
        mode: program.label, hour: date.getHours(), date, records, skips, skipThreshold,
        fitFor, programFit, random,
      };
      // Recent artist spacing may relax, but same-day filtering remains intact
      // until compatible fresh choices have been exhausted.
      for (const limits of [{}, { historyLimit: 6, artistLimit: 1 }, {
        historyLimit: 0, artistLimit: 0, avoidCurrentArtist: false,
      }]) {
        const result = await choose({ ...options, ...limits }, pick);
        if (result) return { clip: result.song.clip, method: result.method };
      }
    }
  }
  return null;
}

module.exports = { neighborhoodForTitle, daypartForDate, videoProgramKey, chooseVideoPlaylist,
  readVideoProfiles, videoProfile, tempoGap, videoAffinity, videoSongKey, unplayedVideoClips, chooseVideoTrack, videoQueueEligible, videoEraEligible };

