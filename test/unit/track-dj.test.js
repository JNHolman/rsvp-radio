"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { source, profile, albumInfoFor, affinity, shortlist, choose, chooseRadio, radioProgram } = require("../../intelligence/track-dj");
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

test("video album information requires an exact local artist and recording match with unambiguous art", () => {
  const a = song("1", {artist:"victoria monét, usher",title:"sos",album:"Jaguar II",albumThumb:"/library/metadata/1/thumb"});
  const b = song("2", {...a,key:"2"});
  assert.deepEqual(albumInfoFor([a,b],"Victoria Monét & Usher","SOS (Dirty)"),
    {album:"Jaguar II",thumb:"/library/metadata/1/thumb"});
  assert.equal(albumInfoFor([a],"Other Artist","SOS"),null);
  assert.equal(albumInfoFor([a],"Victoria Monét & Usher","SOS (Remix)"),null);
  assert.equal(albumInfoFor([a,{...b,album:"Compilation",albumThumb:"/library/metadata/2/thumb"}],"Victoria Monét, Usher","SOS"),null);
});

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

test("noon seed holds for three clean plays before moving through adjacent daytime roles", async () => {
  const r = (key,neighborhoods,energy=2) => song(key,{family:"rnb",era:1980,neighborhoods,energy,bpm:90});
  const sweet = r("1",["slow jams","soul sessions"]);
  const slow = r("2",["slow jams"]);
  const soul = r("3",["soul sessions"]);
  const day = r("4",["r&b day party"],3);
  const club = r("5",["r&b party / uptempo"],4);
  const game = r("6",["game night"],4);
  const options = {...run,current:sweet,songs:[slow,soul,day,club,game],lane:"slow jams",mode:"lounge",
    date:new Date(2026,11,23,12),clean:2};
  assert.equal((await chooseRadio(options)).lane,"slow jams");
  const intoSoul = await chooseRadio({...options,clean:3});
  assert.equal(intoSoul.lane,"soul sessions");
  const intoDay = await chooseRadio({...options,current:soul,lane:"soul sessions",clean:3});
  assert.equal(intoDay.lane,"r&b day party");
  const evening = {...options,current:day,lane:"r&b day party",date:new Date(2026,11,23,17),clean:3,mode:"rap"};
  assert.equal((await chooseRadio(evening)).lane,"r&b party / uptempo");
  assert.equal((await chooseRadio({...evening,current:club,lane:"r&b party / uptempo"})).lane,"game night");
  const at430 = radioProgram(new Date(2026,11,23,16,30));
  const at445 = radioProgram(new Date(2026,11,23,16,45));
  const at5 = radioProgram(new Date(2026,11,23,17));
  assert.equal(at430["game night"],0);
  assert.equal(at445["game night"],3);
  assert.equal(at5["game night"],6);
  assert.equal(at5["cookout / family reunion"],undefined);
});

test("two skips explore an adjacent role, while one skip preserves the seed", async () => {
  const seed = song("1",{family:"rnb",era:1990,neighborhoods:["slow jams"],energy:2,bpm:80});
  const slow = {...seed,key:"2",artist:"other",title:"slow"};
  const lounge = {...seed,key:"3",artist:"another",title:"lounge",neighborhoods:["lounge"],bpm:84};
  const blocked = {...seed,key:"4",artist:"exiled",title:"exiled",neighborhoods:["soul sessions"]};
  const options = {...run,current:seed,songs:[slow,lounge,blocked],date:new Date(2026,11,23,12),
    mode:"lounge",lane:"slow jams",clean:0,records:{4:{strikes:5}}};
  assert.equal((await chooseRadio({...options,skips:1})).song.key,"2");
  assert.equal((await chooseRadio({...options,skips:2,skippedLanes:["slow jams"]})).song.key,"3");
});

test("radio never relaxes recent recording protection or permanent exile", async () => {
  const seed = song("1",{neighborhoods:["soul sessions"]});
  const repeat = song("2",{neighborhoods:["soul sessions"]});
  const exiled = song("3",{neighborhoods:["soul sessions"]});
  const result = await chooseRadio({...run,current:seed,songs:[seed,repeat,exiled],history:[repeat],
    lane:"soul sessions",records:{3:{strikes:5}},date:new Date(2026,11,23,12)});
  assert.equal(result,null);
  const alternative = song("4",{neighborhoods:["lounge"]});
  const chosen = await chooseRadio({...run,current:seed,songs:[seed,repeat,exiled,alternative],history:[],recentKeys:["2"],recentTracks:[repeat],lane:"soul sessions",records:{3:{strikes:5}},date:new Date(2026,11,23,12)});
  assert.equal(chosen.song.key,"4");
});

test("reconciled tracks missing from the era playlists can seed Radio by exact identity", async () => {
  const live = {ratingKey:"9",type:"track",title:"A",grandparentTitle:"",Media:[{Part:[{file:"/mnt/music/RSVP Radio/90s/test.mp3"}]}]};
  const data = new Map([["9",{title:"A",artist:"",path:"90s/test.mp3",family:"rnb",era:1990,neighborhoods:["Slow Jams"],bpm:85}]]);
  const songs = await catalog(async route => route === "/playlists" ? {Metadata:[]} : {Metadata:[live]},data);
  assert.equal(songs.get("9").bpm,85);
  assert.equal(songs.get("9").family,"rnb");
  assert.equal(profile({...live,title:"wrong"},null,data),null);
});

test("a recently played clean edition blocks the same dirty recording even if its Plex key differs", async () => {
  const seed=song("1",{neighborhoods:["game night"],family:"rap",era:2020,bpm:80});
  const old=song("2",{...seed,key:"2",artist:"same feat. guest",title:"Hit (Clean)"});
  const duplicate={...old,key:"3",artist:"same",title:"Hit (Dirty)"};
  const fresh={...seed,key:"4",artist:"different",title:"Fresh"};
  const result=await chooseRadio({...run,current:seed,songs:[duplicate,fresh],recentKeys:["2"],recentTracks:[old],lane:"game night",history:[]});
  assert.equal(result.song.key,"4");
});

test("video artwork matches spelling and featured credits only for a unique recording", () => {
  const original = {artist:"Fat Joe feat. Ashanti",title:"What's Luv?",album:"Jealous Ones Still Envy (J.O.S.E.)",albumThumb:"/library/metadata/17/thumb"};
  assert.deepEqual(albumInfoFor([original],"Fat Joe ft. Ashanti Ja Rule","Whats Love (Dirty)"),{album:original.album,thumb:original.albumThumb});
  assert.equal(albumInfoFor([original],"Other Artist","Whats Love"),null);
  assert.equal(albumInfoFor([original],"Fat Joe","Whats Love (Remix)"),null);
  assert.equal(albumInfoFor([original,{...original,artist:"Fat Joe",album:"Other Edition",albumThumb:"/library/metadata/18/thumb"}],"Fat Joe ft. Ashanti Ja Rule","Whats Love"),null);
});

test("rotation freshness beats accumulated play count for equally compatible records",()=>{
  const v=(key,artist)=>({key,artist,title:key,family:"rnb",era:2000,bpm:90,genre:["rnb"],energy:3,groove:["swing"],mood:["upbeat"],neighborhoods:["r&b day party"],rating:0});
  const date=new Date(2026,11,27,12), a=v("1","A"), b=v("2","B"), c=v("3","C");
  const opts={songs:[b,c],current:a,history:[],mode:"rnb",hour:12,records:{"2":{plays:100,history:[{type:"redemption",ts:date.getTime()-3600000}]},"3":{plays:0}},skips:0,random:()=>0,date};
  assert.equal(shortlist(opts)[0].song.key,"3");
  assert.equal(shortlist({...opts,records:{"3":{strikes:5}}})[0].song.key,"2");
});
