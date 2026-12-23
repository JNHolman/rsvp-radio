"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {beatTempo,inspectAudio,classifyRecording,createMusicIngest} = require("../../intelligence/music-ingest");

test("embedded recording tags are authoritative and avoid decoding", async () => {
  const calls=[];
  const result = await inspectAudio("/music/example.mp3",async (cmd) => {
    calls.push(cmd);
    return {stdout:JSON.stringify({format:{tags:{TBPM:"93",RSVP_NEIGHBORHOODS:"R&B Party / Uptempo|Blend / Rap-R&B"}}})};
  });
  assert.deepEqual(calls,["ffprobe"]);
  assert.equal(result.bpm,93);
  assert.equal(result.bpmEvidence,"embedded audio BPM");
  assert.equal(result.tags.rsvp_neighborhoods,"R&B Party / Uptempo|Blend / Rap-R&B");
});
test("stable beat times establish tempo; erratic intervals do not", () => {
  assert.equal(beatTempo(Array.from({length:40},(_,i)=>(i*0.6).toFixed(2)).join("\n")),100);
  let at=0;
  assert.equal(beatTempo(Array.from({length:40},(_,i)=>(at+=[0.23,0.41,0.71,1.35,2.21][i%5]).toFixed(2)).join("\n")),null);
  assert.equal(beatTempo("0.5\n1.0\n1.5"),null);
});
test("new recording classification honors the allowed lanes without inventing tempo", async () => {
  const job={track:{ratingKey:"4",title:"Unknown",grandparentTitle:"Artist"},pool:{family:"rnb",era:2020},
    relative:"song.mp3",file:"/music/song.mp3",fingerprint:"stable",now:()=>10};
  const row=await classifyRecording(job,async()=>({probed:true,tags:{rsvp_neighborhoods:"Slow Jams|invented",rsvp_energy:"2"},bpm:78,bpmEvidence:"embedded audio BPM"}),
    async()=>{throw Error("should not call model");});
  assert.deepEqual(row.neighborhoods,["slow jams"]);
  assert.equal(row.bpm,78);
  assert.equal(row.retryAt,0);
  const pending=await classifyRecording(job,async()=>({probed:true,tags:{},bpm:null}),async()=>JSON.stringify({confidence:"low",neighborhoods:["game night"],bpm:123}));
  assert.deepEqual(pending.neighborhoods,[]);
  assert.equal(pending.bpm,null);
  assert.ok(pending.retryAt>10);
  const recognized=await classifyRecording(job,async()=>({probed:true,tags:{},bpm:95,bpmEvidence:"measured stable beat intervals"}),async()=>JSON.stringify({confidence:"high",neighborhoods:["Blend / Rap-R&B","invalid"],mood:"playful",energy:4,bpm:140}));
  assert.deepEqual(recognized.neighborhoods,["blend / rap-r&b"]);
  assert.equal(recognized.bpm,95);
});
test("background ingestion persists only new profiles and reuses unchanged recordings", async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rsvp-ingest-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,"music");
  fs.mkdirSync(root);
  const file=path.join(root,"song.mp3"),filename=path.join(dir,"neighborhoods-auto.json");
  const curated=path.join(dir,"neighborhoods.json");
  fs.writeFileSync(curated,"[]");fs.writeFileSync(file,"recording");
  const track={type:"track",title:"New song",grandparentTitle:"Artist",ratingKey:"25",Media:[{Part:[{file}]}]};
  const pool={family:"rnb",era:2020};
  let reads=0;
  const opts={root,filename,inspect:async()=>{reads++;return{probed:true,tags:{rsvp_neighborhoods:"Lounge"},bpm:90,bpmEvidence:"embedded audio BPM"};}};
  let ingest=createMusicIngest(opts);
  const first=ingest.lookup(track,pool);
  assert.ok(first.job);
  await ingest.enqueue([first.job]);
  assert.equal(ingest.lookup(track,pool).record.bpm,90);
  assert.equal(ingest.lookup(track,pool).job,null);
  ingest=createMusicIngest(opts);
  assert.equal(ingest.lookup(track,pool).job,null);
  assert.equal(reads,1);
  assert.equal(fs.readFileSync(curated,"utf8"),"[]");
  fs.appendFileSync(file,"changed");
  assert.ok(ingest.lookup(track,pool).job);
  assert.equal(ingest.lookup(track,pool).record,null);
  const outside=path.join(dir,"outside.mp3"),link=path.join(root,"link.mp3");
  fs.writeFileSync(outside,"outside");fs.symlinkSync(outside,link);
  assert.equal(ingest.lookup({...track,Media:[{Part:[{file:link}]}]},pool).job,null);
});
