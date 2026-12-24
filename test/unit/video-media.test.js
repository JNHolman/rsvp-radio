"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {labelsForVideo,readVideoMediaManifest,resolveRecording,resolveAppleRecording,appleArtUrl,createExternalMetadata}=require("../../intelligence/video-media");
const group="3736f131-4c94-3df6-8c73-54c80d6f7de8";
test("presentation removes pool flags but preserves meaningful title parentheses and remixes",()=>{
  assert.deepEqual(labelsForVideo("/mnt/video/Artist - Song (Remix) (Dirty).mp4"),{artist:"Artist",title:"Song (Remix)",lookupTitle:"Song (Remix)"});
  assert.equal(labelsForVideo("Artist - Flex (Ooh Ooh Ooh) (Club).mp4").title,"Flex (Ooh Ooh Ooh)");
});
test("loudness gain matches exact measured size, attenuates and protects peak",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rsvp-media-test-"));const file=path.join(dir,"video-media.json");
  try {
    fs.writeFileSync(file,JSON.stringify({version:1,targetLufs:-16,peakCeilingDb:-1.5,files:[
      {file:"A.mp4",bytes:100,lufs:-8,truePeak:1,metadata:{title:"Song",album:"Album",releaseGroup:group}},
      {file:"B.mp4",bytes:200,lufs:-20,truePeak:0.5},
      {file:"C.mp4",bytes:300,lufs:-20,truePeak:-4}
    ]}));
    const m=readVideoMediaManifest(file);
    assert.ok(Math.abs(m.volume("A.mp4",100)-Math.pow(10,-8/20))<1e-9);
    assert.ok(Math.abs(m.volume("B.mp4",200)-Math.pow(10,-2/20))<1e-9);
    assert.equal(m.volume("C.mp4",300),1);
    assert.equal(m.volume("A.mp4",101),1);
    assert.equal(m.volume("unmeasured.mp4",100),1);
    assert.equal(m.metadata("A.mp4").releaseGroup,group);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test("public artwork resolver rejects wrong artists, remixes, compilations and competing albums",()=>{
  const release={status:"Official",date:"1992-11-17","release-group":{id:group,title:"Jade to the Max","primary-type":"Album"}};
  const rec={title:"Don’t Walk Away (album version)","artist-credit":[{name:"Jade"}],releases:[release]};
  const id=labelsForVideo("Jade - Don't Walk Away (Dirty).mp4");
  assert.deepEqual(resolveRecording([rec],id),{title:"Don’t Walk Away",album:"Jade to the Max",releaseGroup:group});
  assert.equal(resolveRecording([{...rec,"artist-credit":[{name:"Other"}]}],id),null);
  assert.equal(resolveRecording([{...rec,title:"Don't Walk Away (Remix)"}],id),null);
  assert.equal(resolveRecording([{...rec,releases:[{...release,"release-group":{...release["release-group"],"secondary-types":["Compilation"]}}]}],id),null);
  assert.equal(resolveRecording([{...rec,releases:[release,{...release,"release-group":{...release["release-group"],id:"b2d8cdb6-370f-3035-b505-562f5d8afd85",title:"Other"}}]}],id),null);
});
test("external music metadata runs one nonblocking lookup and caches repeated requests",async()=>{
  const calls=[];
  const lookup=createExternalMetadata({fetchImpl:async(url,opts)=>{
    calls.push(url.toString());
    if(url.hostname==="itunes.apple.com") return {ok:true,json:async()=>({results:[]})};
    assert.match(opts.headers["User-Agent"],/RSVP-Radio/);
    return {ok:true,json:async()=>({recordings:[{title:"Song","artist-credit":[{name:"Artist"}],releases:[{status:"Official","release-group":{id:group,title:"Album","primary-type":"Album"}}]}]})};
  }});
  const labels=labelsForVideo("Artist - Song (Dirty).mp4");
  assert.equal(lookup.find(labels),null);assert.equal(lookup.find(labels),null);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(lookup.find(labels).album,"Album");
  assert.equal(calls.length,2);
});

test("Apple metadata matches the five observed videos and rejects artist, remix and unsafe art mismatches",()=>{
  const cases=[["Ari Lennox - Pressure (Dirty).mp4",[{"artistName":"Ari Lennox","trackName":"Pressure","collectionName":"Pressure - Single","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"Ari Lennox","trackName":"Pressure","collectionName":"age/sex/location","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"Smooth Jazz All Stars","trackName":"Pressure (Instrumental)","collectionName":"Other","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"}],"age/sex/location"],["Usher ft. Summer Walker and 21 Savage - Good Good (Dirty).mp4",[{"artistName":"USHER, Summer Walker & 21 Savage","trackName":"Good Good","collectionName":"Good Good - Single","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"USHER, Summer Walker & 21 Savage","trackName":"Good Good","collectionName":"COMING HOME","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"USHER, Summer Walker & 21 Savage","trackName":"Good Good","collectionName":"COMING HOME (Expanded Edition)","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"Ashanti","trackName":"Good Good","collectionName":"The Declaration","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"}],"COMING HOME"],["H.E.R. ft. Chris Brown - Come Through (Dirty).mp4",[{"artistName":"H.E.R.","trackName":"Come Through (feat. Chris Brown)","collectionName":"Come Through (feat. Chris Brown) - Single","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"H.E.R.","trackName":"Come Through (feat. Chris Brown)","collectionName":"Back of My Mind (Apple Music Edition)","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"}],"Back of My Mind (Apple Music Edition)"],["Usher - Nice And Slow '97 (Dirty).mp4",[{"artistName":"USHER","trackName":"Nice & Slow","collectionName":"My Way","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"USHER","trackName":"Nice & Slow (Radio Version)","collectionName":"My Way (25th Anniversary Edition)","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"}],"My Way"],["SZA - Good Days (Dirty).mp4",[{"artistName":"SZA","trackName":"Good Days","collectionName":"SOS","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"SZA","trackName":"Good Days","collectionName":"Good Days - Single","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"},{"artistName":"SZA","trackName":"Good Days","collectionName":"SOS Deluxe: LANA","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"}],"SOS"]];
  for (const [filename,results,album] of cases) {
    const r=resolveAppleRecording(results,labelsForVideo(filename));
    assert.equal(r?.album,album,filename);
    assert.match(r.artwork,/400x400bb\.jpg$/);
  }
  const row=cases[0][1][0];
  const usher=cases[3];
  assert.equal(resolveAppleRecording([...usher[1],{...usher[1][0],collectionName:"Essential: Soul Love"}],labelsForVideo(usher[0])).album,"My Way");
  const labels=labelsForVideo("Ari Lennox - Pressure (Dirty).mp4");
  assert.equal(resolveAppleRecording([{...row,artistName:"Other"}],labels),null);
  assert.equal(resolveAppleRecording([{...row,trackName:"Pressure (Remix)"}],labels),null);
  assert.equal(resolveAppleRecording([{...row,artworkUrl100:"https://example.com/image/thumb/cover.jpg"}],labels),null);
  assert.equal(appleArtUrl("https://is1-ssl.mzstatic.com/preview/audio.m4a"),"");
  assert.equal(appleArtUrl("https://is1-ssl.mzstatic.com.evil.test/image/thumb/cover.jpg"),"");
});
test("Apple exact metadata is cached without MusicBrainz fallback",async()=>{
  const calls=[];
  const row={"artistName":"Ari Lennox","trackName":"Pressure","collectionName":"age/sex/location","artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/a/cover.jpg/100x100bb.jpg"};
  const lookup=createExternalMetadata({fetchImpl:async url=>{calls.push(url.toString());return {ok:true,json:async()=>({results:[row]})};}});
  const labels=labelsForVideo("Ari Lennox - Pressure (Dirty).mp4");
  assert.equal(lookup.find(labels),null);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(lookup.find(labels).album,"age/sex/location");
  assert.equal(calls.length,1);
  assert.match(calls[0],/itunes\.apple\.com\/search/);
});
