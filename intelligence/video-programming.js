"use strict";

// TV's curated neighborhoods are independent of Radio's four modes. The
// compatibility mode is only used by the existing manual mode controls.
const NEIGHBORHOODS = [
  ["Lounge", "smooth", "lounge", ["Lounge"]],
  ["Grown & Smooth", "smooth", "lounge", ["Grown and Smooth", "Grown and Smooth R&B"]],
  ["Soul Sessions", "smooth", "rnb", ["Soul Sessions"]],
  ["R&B Day Party", "day", "rnb", ["R&B Day Party", "R&B Brunch"]],
  ["Cookout Hits", "day", "lounge", ["Cookout", "Cookout Hits", "Cookout / Family Reunion", "Family Reunion"]],
  ["90s Hits", "nostalgia", "lounge", ["90s Hits", "90s Essentials"]],
  ["2000s Hits", "nostalgia", "lounge", ["2000s Hits", "2000s Essentials"]],
  ["Throwback Hits", "nostalgia", "lounge", ["Throwback Hits", "Throwbacks"]],
  ["Funk / Disco", "day", "lounge", ["Funk", "Funk / Disco", "Funk / Disco / Boogie"]],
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
    "Funk / Disco": 2, "Southern Soul / Trail Ride": 2,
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

module.exports = { neighborhoodForTitle, daypartForDate, chooseVideoPlaylist };
