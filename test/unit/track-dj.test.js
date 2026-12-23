"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { source, profile, affinity, shortlist, choose } = require("../../intelligence/track-dj");
const { cursor, catalog } = require("../../intelligence/plex-dj");
const { buildClaudePickFn } = require("../../intelligence/lane-steering");

function song(key, overrides = {}) {
  return {
    key, artist:"artist"+key, title:"track"+key, family:"soul", era:1970,
    energy:3, mood:["warm"], groove:["funk"], genre:["soul"], neighborhoods:["cookout"], rating:0, ...overrides,
  };
}
const run = {
  current:song("1"), history:[], records:{}, skips:0, random:() => 0, hour:17, mode:"rap",
  songs:[song("2"),song("3"),song("4",{family:"rap",era:2020,energy:5,mood:[],groove:[],neighborhoods:["club"]})],
};

test("an evening boundary cannot displace a funk seed, but an explicit rap choice can", () => {
  assert.deepEqual(shortlist(run).map(row => row.song.key),["2","3"]);
  const rap = run.songs[2];
  const next = shortlist({...run, current:rap, songs:[...run.songs,{...rap,artist:"other",key:"9"}]});
  assert.deepEqual(next.map(row => row.song.key),["9"]);
});

test("tempo ranks compatible recordings and treats half/double time alike", () => {
  const seed = song("1",{bpm:75});
  const close = song("2",{bpm:77});
  const double = song("3",{bpm:150});
  const distant = song("4",{bpm:110});
  const unknown = song("5");
  assert.equal(affinity(seed,double),affinity(seed,song("6",{bpm:75})));
  assert.ok(affinity(seed,close)>affinity(seed,unknown));
  assert.ok(affinity(seed,unknown)>affinity(seed,distant));
  assert.equal(affinity(seed,distant),affinity(distant,seed));
  assert.equal(affinity({...seed,bpm:0},close),affinity({...seed,bpm:0},unknown));
  assert.equal(affinity(seed,song("7",{bpm:75,energy:5})),null);
  assert.deepEqual(shortlist({...run,current:seed,songs:[distant,unknown,close,double]}).map(x=>x.song.key),["3","2","5"]);
  assert.equal(shortlist({...run,current:seed,songs:[unknown]})[0].song.key,"5");
});

test("recent artists, repeats and benched tracks stay out of rotation", () => {
  const rows = shortlist({...run, songs:[...run.songs,song("5",{artist:"artist1"})],
    history:[song("2")], records:{3:{strikes:5}}});
  assert.equal(rows.length,0);
});

test("a genre bridge needs shared musical evidence and manageable energy", () => {
  const bridge = song("6",{family:"rnb",era:1980,energy:4});
  const fast = song("7",{family:"rap",energy:5});
  const unrelated = song("8",{family:"rap",neighborhoods:["party"],groove:[]});
  assert.deepEqual(shortlist({...run,songs:[fast,bridge,unrelated]}).map(x => x.song.key),["6"]);
});

test("skip steering uses only a compatible anonymous shortlist and falls back on errors", async () => {
  const options = {...run,skips:2};
  let calls = 0;
  const pick = buildClaudePickFn({apiKey:"test",fetchImpl:async (_,req) => {
    calls++;
    const input = JSON.parse(req.body).messages[0].content;
    assert.doesNotMatch(input,/artist1|track2|artist4/);
    return {ok:true,json:async () => ({content:[{type:"text",text:"2"}]})};
  }});
  assert.equal((await choose(run,pick)).method,"local");
  assert.equal((await choose(options,pick)).song.key,"3");
  assert.equal(calls,1);
  for (const failed of [async () => "99",async () => {throw Error("timeout");}]) {
    assert.equal((await choose(options,failed)).method,"local");
  }
});

test("only verified metadata matching the exact recording is applied", () => {
  const live = {ratingKey:"8",type:"track",title:"A",grandparentTitle:"B",Media:[{Part:[{file:"/mnt/music/RSVP Radio/80s/test.mp3"}]}]};
  const data = new Map([["8",{title:"A",artist:"B",path:"80s/test.mp3",energy:4,bpm:96,neighborhoods:["Lounge","Game Night"]}]]);
  assert.equal(profile(live,source("80s R&B"),data).neighborhoods.length,2);
  assert.equal(profile(live,source("80s R&B"),data).bpm,96);
  assert.equal(profile({...live,title:"A (live)"},source("80s R&B"),data).bpm,0);
  assert.equal(profile({...live,Media:[]},source("80s R&B"),data).bpm,0);
  for (const bpm of [null,NaN,0,400,-90]) {
    assert.equal(profile(live,source("80s R&B"),new Map([["8",{...data.get("8"),bpm}]])).bpm,0);
  }
  assert.equal(profile({...live,title:"A (live)"},source("80s R&B"),data).energy,0);
  assert.equal(profile({...live,Media:[]},source("80s R&B"),data).energy,0);
  assert.equal(source("2020s Hip Hip").family,"rap");
  assert.equal(source("2020sR&B").era,2020);
  assert.equal(source("90s Hip Hop").era,1990);
  assert.equal(source("WRAP Videos"),null);
});

test("only RSVP audio lists are paged, and duplicate recording IDs coalesce", async () => {
  const songs = await catalog(async (route,params) => {
    if (route === "/playlists") return {Metadata:[
      {ratingKey:"1",title:"Reggae",playlistType:"audio",leafCount:2},
      {ratingKey:"2",title:"80s R&B",playlistType:"video"},
      {ratingKey:"3",title:"Personal",playlistType:"audio"},
    ]};
    assert.equal(route,"/playlists/1/items");
    const offset = params["X-Plex-Container-Start"];
    return {Metadata:[{playlistItemID:offset+1,type:"track",ratingKey:"8",title:"Test",grandparentTitle:"Example"}]};
  },new Map());
  assert.equal(songs.size,1);
});

test("a stale selection or truncated play queue cannot authorize an append", () => {
  const ctx = {queueId:"10",ratingKey:"3",itemId:"8"};
  const q = {playQueueID:10,playQueueSelectedItemID:8,playQueueTotalCount:2,
    Metadata:[{ratingKey:"3",playQueueItemID:"8"}]};
  assert.equal(cursor(q,ctx).tail,false);
  assert.equal(cursor({...q,offset:1},ctx).tail,true);
  assert.equal(cursor(q,{...ctx,itemId:"7"}),null);
  assert.equal(cursor({...q,playQueueID:11},ctx),null);
  assert.equal(cursor({...q,playQueueTotalCount:undefined},ctx).tail,false);
});
