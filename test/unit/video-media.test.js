"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {labelsForVideo,readVideoMediaManifest,resolveRecording,createExternalMetadata}=require("../../intelligence/video-media");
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
    calls.push(url.toString());assert.match(opts.headers["User-Agent"],/RSVP-Radio/);
    return {ok:true,json:async()=>({recordings:[{title:"Song","artist-credit":[{name:"Artist"}],releases:[{status:"Official","release-group":{id:group,title:"Album","primary-type":"Album"}}]}]})};
  }});
  const labels=labelsForVideo("Artist - Song (Dirty).mp4");
  assert.equal(lookup.find(labels),null);assert.equal(lookup.find(labels),null);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(lookup.find(labels).album,"Album");
  assert.equal(calls.length,1);
});
