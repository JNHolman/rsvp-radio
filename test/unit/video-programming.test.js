"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { neighborhoodForTitle, daypartForDate, chooseVideoPlaylist } = require("../../intelligence/video-programming");

const at = hour => new Date(2026, 11, 22, hour);
const playlist = (ratingKey, title) => ({ ratingKey, title });
const titles = [
  "Lounge", "Cookout Hits", "90s Essentials", "2000s Hits", "Game Night",
  "90s Slow Jams", "2000s Slow Jams", "Party / Club Rap", "RAP Videos",
].map((title, i) => playlist(String(i + 1), title));

test("exact curated names distinguish nostalgia, current programming and slow jams", () => {
  assert.equal(neighborhoodForTitle("RSVP TV - 90's Essentials Videos").name, "90s Hits");
  assert.equal(neighborhoodForTitle("RSVP TV: Cookout / Family Reunion").name, "Cookout Hits");
  assert.equal(neighborhoodForTitle("90s Slow Jams").name, "90s Slow Jams");
  assert.equal(neighborhoodForTitle("2010–2026 Slow Jams").name, "2010–2026 Slow Jams");
  assert.equal(neighborhoodForTitle("Game Night").name, "Game Night");
  assert.equal(neighborhoodForTitle("Random Music Videos"), null);
  assert.equal(neighborhoodForTitle("RAP Videos"), null);
});

test("TV uses its own local dayparts and selects the agreed video neighborhoods", () => {
  for (const [hour, label, allowed] of [
    [5, "Morning Lounge", ["Lounge"]],
    [10, "Brunch & Cookout", ["Lounge", "Cookout Hits", "90s Essentials", "2000s Hits"]],
    [14, "Afternoon Hits", ["Cookout Hits", "90s Essentials", "2000s Hits"]],
    [18, "Game Night & Party", ["90s Essentials", "2000s Hits", "Game Night", "Party / Club Rap"]],
    [23, "Late Night", ["90s Slow Jams", "2000s Slow Jams", "Lounge"]],
    [4, "Late Night", ["90s Slow Jams", "2000s Slow Jams", "Lounge"]],
  ]) {
    assert.equal(daypartForDate(at(hour)).label, label);
    for (const draw of [0, 0.25, 0.5, 0.75, 0.999]) {
      assert.ok(allowed.includes(chooseVideoPlaylist(titles, { date: at(hour), random: () => draw }).title));
    }
  }
});

test("Auto DJ selects a different suitable playlist and does not fall back to uncurated videos", () => {
  const current = playlist("1", "Game Night");
  assert.equal(chooseVideoPlaylist([current, playlist("2", "Party / Club Rap")], {
    date: at(20), currentKey: "1", currentTitle: current.title, random: () => 0,
  }).title, "Party / Club Rap");
  assert.equal(chooseVideoPlaylist([current, playlist("3", "RAP Videos")], {
    date: at(20), currentKey: "1", currentTitle: current.title,
  }), null);
  assert.equal(chooseVideoPlaylist([playlist("3", "RAP Videos")], { date: at(20) }), null);
});
