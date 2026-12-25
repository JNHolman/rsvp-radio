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


test("a chosen first video seeds compatible tempo and mood instead of forcing the day's program", async () => {
  const { chooseVideoTrack } = require("../../intelligence/video-programming");
  const clip = (ratingKey, fileName, playlistTitle) => ({ ratingKey, title: fileName, fileName, playlistTitle, playlistKey: "41" });
  const seed = clip("1", "A - Slow (Dirty).mp4", "90s Slow Jams");
  const smooth = clip("2", "B - Slow (Dirty).mp4", "2000s Slow Jams");
  const fast = clip("3", "C - Party (Dirty).mp4", "Game Night");
  const profiles = new Map([
    ["a - slow (dirty)", { bpm: 70, era: 1990, neighborhoods: ["Slow Jams"] }],
    ["b - slow (dirty)", { bpm: 72, era: 2000, neighborhoods: ["Slow Jams"] }],
    ["c - party (dirty)", { bpm: 124, era: 2020, neighborhoods: ["Game Night"] }],
  ]);
  const result = await chooseVideoTrack({ clips: [seed, smooth, fast], current: seed, profiles, date: at(20), random: () => 0 });
  assert.equal(result.clip.ratingKey, "2");
});

test("early skips steer toward another compatible neighborhood, exclude recent and exiled videos", async () => {
  const { chooseVideoTrack } = require("../../intelligence/video-programming");
  const v = (ratingKey, fileName, playlistTitle) => ({ ratingKey, title: fileName, fileName, playlistTitle, playlistKey: "41" });
  const current = v("1", "A - Current.mp4", "Game Night");
  const same = v("2", "B - Current.mp4", "Game Night");
  const alternative = v("3", "C - Club.mp4", "Party / Club Rap");
  const exiled = v("4", "D - Club.mp4", "Party / Club Rap");
  const recent = v("5", "E - Club.mp4", "Party / Club Rap");
  const profiles = new Map([current,same,alternative,exiled,recent].map(c =>
    [c.fileName.replace(".mp4","").toLowerCase(), { bpm: 100, era: 2020 }]));
  const result = await chooseVideoTrack({ clips: [current,same,alternative,exiled,recent],
    current, history:[recent], profiles, records: { "4": { strikes: 5 } }, skips:2, date:at(20), random:()=>0 });
  assert.equal(result.clip.ratingKey,"3");
});

test("tempo evidence requires the exact video edit and accepts half-time notation", () => {
  const { videoProfile, tempoGap } = require("../../intelligence/video-programming");
  const profiles = new Map([["a - song (dirty)", { bpm: 90, era: 2000, neighborhoods: ["Throwback Hits"] }]]);
  assert.equal(videoProfile({ ratingKey:"1", fileName:"A - Song (Dirty).mp4", playlistTitle:"2000s Hits" },profiles).bpm,90);
  assert.equal(videoProfile({ ratingKey:"2", fileName:"A - Song (Remix).mp4", playlistTitle:"2000s Hits" },profiles).bpm,0);
  assert.equal(tempoGap(90,180),0);
});

test("same-day video decisions favor unplayed songs across playlists and edits", async () => {
  const { chooseVideoTrack, unplayedVideoClips } = require("../../intelligence/video-programming");
  const clip = (ratingKey, fileName, playlistTitle="2000s Hits") => ({ ratingKey, fileName, title:fileName, playlistTitle });
  const current = clip("1", "A - Current.mp4");
  const repeated = clip("2", "B - Pressure (Dirty).mp4");
  const alternate = clip("3", "B - Pressure (Clean) (Request).mp4", "90s Hits");
  const fresh = clip("4", "C - Fresh.mp4");
  const yesterday = clip("5", "D - Yesterday.mp4");
  const records = {
    "2": { history:[{type:"redemption",ts:at(10).getTime()}] },
    "5": { history:[{type:"redemption",ts:new Date(2026,11,21,23,59).getTime()}] },
  };
  const clips = [repeated,alternate,fresh,yesterday];
  assert.deepEqual(unplayedVideoClips(clips,records,at(18)).map(c=>c.ratingKey),["4","5"]);
  const profiles = new Map([current,repeated,alternate,fresh,yesterday].map(c=>[
    c.fileName.replace(".mp4","").toLowerCase(),{bpm:100,era:2000}
  ]));
  const opts = { current, clips, records, profiles, date:at(18), random:()=>0 };
  const result = await chooseVideoTrack(opts);
  assert.ok(["4","5"].includes(result.clip.ratingKey));
  // Fall back to an already heard record only if no compatible fresh one is left.
  assert.ok(["2","3"].includes((await chooseVideoTrack({...opts,clips:[repeated,alternate]})).clip.ratingKey));
  // The same persisted history resets at the local calendar-day boundary.
  assert.equal(unplayedVideoClips([repeated,alternate],records,new Date(2026,11,23,0)).length,2);
});

test("same-day protection is not dropped by relaxing artist or tempo spacing", async () => {
  const { chooseVideoTrack } = require("../../intelligence/video-programming");
  const clip=(ratingKey,fileName)=>({ratingKey,fileName,title:fileName,playlistTitle:"2000s Hits"});
  const current=clip("1","A - Current.mp4"), repeat=clip("2","B - Repeat.mp4"), fresh=clip("3","A - Fresh.mp4");
  const profiles=new Map([["a - current",{bpm:100}],["b - repeat",{bpm:100}],["a - fresh",{bpm:130}]]);
  const result=await chooseVideoTrack({current,clips:[repeat,fresh],profiles,date:at(18),
    records:{"2":{history:[{ts:at(10).getTime(),type:"redemption"}]}},random:()=>0});
  assert.equal(result.clip.ratingKey,"3");
});
