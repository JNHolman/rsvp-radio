"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { radioLanes, recordingMatches } = require("./track-dj");
const { writeJsonAtomic } = require("./atomic-json");

const run = promisify(execFile);
const RETRY_MS = 24*60*60*1000;
const normalize = value => String(value || "").normalize("NFKC").trim().toLowerCase();
const text = value => typeof value === "string" ? value.trim().slice(0,400) : "";
const labels = values => [...new Set((Array.isArray(values) ? values : []).map(normalize).filter(n => radioLanes.includes(n)))];
const bpmValue = value => /^\d+(?:\.\d+)?(?:\s*bpm)?$/i.test(String(value || "").trim()) &&
  parseFloat(value) >= 40 && parseFloat(value) <= 240 ? parseFloat(value) : null;
const energyValue = value => Number.isInteger(Number(value)) && Number(value)>=1 && Number(value)<=5 ? Number(value) : 0;
const tagList = values => (Array.isArray(values) ? values : []).map(v => text(v.tag)).filter(Boolean);
const median = values => { const s = [...values].sort((a,b)=>a-b); return (s[(s.length-1)>>1]+s[s.length>>1])/2; };

// A beat tracker can alternate between normal and half time. Require consistent
// intervals, rather than accepting a single BPM number from unstable audio.
function beatTempo(output) {
  const beats = String(output).split(/\r?\n/).map(line => line.trim())
    .filter(line => /^\d+(?:\.\d+)?$/.test(line)).map(Number);
  if (beats.length < 25 || beats.at(-1)-beats[0] < 12) return null;
  const intervals = beats.slice(1).map((beat,i)=>beat-beats[i]);
  if (intervals.some(n=>n<=0)) return null;
  const middle = median(intervals);
  if (!(middle > 0)) return null;
  const aligned = intervals.map(n => [n,n/2,n*2].sort((a,b)=>Math.abs(a-middle)-Math.abs(b-middle))[0]);
  const stable = aligned.filter(n=>Math.abs(n/middle-1)<=0.08);
  if (stable.length < 24 || stable.length/intervals.length < 0.8) return null;
  return bpmValue((60/median(stable)).toFixed(1));
}

async function inspectAudio(file, execute = run, plexBpm) {
  let tags = {}, probed = false;
  try {
    const {stdout} = await execute("ffprobe",["-v","error","-show_entries","format_tags:stream_tags","-of","json",file],
      {timeout:15000,maxBuffer:512*1024});
    const result = JSON.parse(stdout);
    const raw = Object.assign({},...(result.streams || []).map(s=>s.tags || {}),result.format?.tags || {});
    tags = Object.fromEntries(Object.entries(raw).map(([k,v])=>[normalize(k),v]));
    probed = true;
  } catch {}
  let bpm = bpmValue(tags.tbpm) || bpmValue(tags.bpm) || bpmValue(tags.tempo);
  let bpmEvidence = bpm ? "embedded audio BPM" : "";
  if (!bpm && bpmValue(plexBpm)) {
    bpm = bpmValue(plexBpm);
    bpmEvidence = "Plex recording BPM";
  }
  if (!bpm) {
    try {
      const {stdout} = await execute("nice",["-n","10","aubio","beat",file,"-r","22050","-B","1024","-H","256","-T","seconds"],
        {timeout:90000,maxBuffer:256*1024});
      bpm = beatTempo(stdout);
      if (bpm) bpmEvidence = "measured stable beat intervals";
    } catch {}
  }
  return {tags,bpm,bpmEvidence,probed};
}

function metadataRoles(family,genre,mood,groove) {
  const g = normalize(genre), m = normalize(mood+" "+groove);
  const roles = new Set();
  const rnb = family === "rnb" || family === "soul";
  const calm = /\b(mellow|relaxed|gentle|smooth|warm|laid.back|reflective|tender)\b/.test(m);
  const dance = /\b(danceable|dancefloor|uptempo|up.tempo|club|party|energetic|bouncy)\b/.test(m);
  const slow = /\b(slow jam|slow dance|ballad|quiet storm)\b/.test(g+" "+m);
  const sensual = /\b(sensual|seductive|erotic)\b/.test(m);
  if (rnb && (slow || (calm && /\b(romantic|tender)\b/.test(m)))) roles.add("slow jams");
  if (rnb && sensual && (calm || slow)) roles.add("bedroom / sensual");
  if (rnb && (calm || /\bneo.soul\b|\bquiet storm\b/.test(g))) roles.add("lounge");
  if (rnb && /\bneo.soul\b/.test(g)) roles.add("soul sessions");
  if (rnb && dance && !slow) roles.add("r&b party / uptempo");
  if (rnb && !slow && /\b(sunny|celebratory|upbeat|feel.good)\b/.test(m)) roles.add("r&b day party");
  if (family === "rap" && dance) roles.add("party / club rap");
  if (family === "rap" && /\b(street rap|gangsta rap|hard.edged)\b/.test(g+" "+m)) roles.add("street rap");
  if (family === "rap" && /\btwerk\b/.test(g+" "+m)) roles.add("twerk");
  if (/\b(southern soul|trail ride)\b/.test(g)) roles.add("southern soul / trail ride");
  if (/\bfunk\b/.test(g) && family === "soul") roles.add("funk");
  if (/\bdisco\b/.test(g) && rnb) roles.add("disco");
  if (/\bblues\b/.test(g) && !/\brhythm and blues\b|\brhythm & blues\b/.test(g)) roles.add("blues");
  if (/\bgolden age hip.hop\b/.test(g)) roles.add("golden age hip-hop");
  return [...roles];
}

async function classifyRecording(job, inspect, pick) {
  const {track,pool,file,relative,fingerprint} = job;
  const audio = await inspect(file,undefined,track.bpm);
  const tags = audio.tags || {};
  const explicit = labels(text(tags.rsvp_neighborhoods || tags.rsvp_neighborhood).split(/[|;,]/));
  const genre = [text(tags.genre),...tagList(track.Genre),...tagList(track.Style)].filter(Boolean).join("|");
  let mood = text(tags.rsvp_mood || tags.mood) || tagList(track.Mood).join("|");
  let groove = text(tags.rsvp_groove);
  let energy = energyValue(tags.rsvp_energy);
  const bpm = bpmValue(audio.bpm) || bpmValue(track.bpm);
  let neighborhoods = explicit.length ? explicit : metadataRoles(pool.family,genre,mood,groove);
  let classification = explicit.length ? "auto_embedded" : neighborhoods.length ? "auto_metadata" : "evidence_pending";
  if (!neighborhoods.length && pick) {
    try {
      const answer = JSON.parse(await pick({classification:{
        title:text(track.title),artist:text(track.originalTitle || track.grandparentTitle),album:text(track.parentTitle),
        family:pool.family,era:pool.era,genre,mood,groove,bpm,allowed:radioLanes,
      }}));
      if (answer.confidence === "high") {
        neighborhoods = labels(answer.neighborhoods).slice(0,4);
        if (neighborhoods.length) {
          classification = "auto_model";
          mood ||= text(answer.mood); groove ||= text(answer.groove);
          energy ||= energyValue(answer.energy);
        }
      }
    } catch {}
  }
  return {key:String(track.ratingKey),title:track.title || "",artist:track.grandparentTitle || "",
    path:relative,family:pool.family,era:pool.era,neighborhoods,mood,groove,energy,bpm,
    bpmEvidence:audio.bpm ? audio.bpmEvidence : bpm ? "Plex recording BPM" : "",
    classification,fingerprint,retryAt:neighborhoods.length && bpm && audio.probed ? 0 : job.now()+RETRY_MS};
}

function createMusicIngest({root,filename,inspect = inspectAudio,pick,clock = Date.now}) {
  let cache = new Map(), writable = true;
  try {
    if (fs.existsSync(filename)) {
      const rows = JSON.parse(fs.readFileSync(filename,"utf8"));
      if (!Array.isArray(rows)) throw Error("invalid profile cache");
      cache = new Map(rows.filter(r=>r && /^\d+$/.test(String(r.key))).map(r=>[String(r.key),r]));
    }
  } catch { writable = false; console.warn("[music-ingest] automatic profile cache unreadable"); }
  const pending = new Map();
  let active = null, running = null;

  function identity(track,pool) {
    const key = String(track.ratingKey || "");
    const file = track.Media?.[0]?.Part?.[0]?.file;
    if (!/^\d+$/.test(key) || track.type !== "track" || !track.title || !file || !path.isAbsolute(file)) return null;
    try {
      const base = fs.realpathSync(root), actual = fs.realpathSync(file);
      const relative = path.relative(root,file), realRelative = path.relative(base,actual);
      if (!relative || relative === ".." || relative.startsWith(".."+path.sep) ||
          !realRelative || realRelative === ".." || realRelative.startsWith(".."+path.sep) ||
          path.isAbsolute(relative) || path.isAbsolute(realRelative) ||
          !/\.(mp3|m4a|aac|flac|wav|ogg|opus|aiff|aif|alac|wma)$/i.test(file)) return null;
      const stat = fs.statSync(actual);
      if (!stat.isFile()) return null;
      const fingerprint = crypto.createHash("sha256").update(JSON.stringify([
        key,relative,stat.size,stat.mtimeMs,track.title,track.grandparentTitle,track.originalTitle,track.parentTitle,
        track.Genre,track.Mood,track.Style,track.bpm,pool.family,pool.era
      ])).digest("hex");
      return {key,file:actual,relative,fingerprint,track,pool,now:clock};
    } catch { return null; }
  }

  function lookup(track,pool) {
    const job = identity(track,pool);
    if (!job) return {record:null,job:null};
    const old = cache.get(job.key);
    const record = old && old.fingerprint === job.fingerprint && recordingMatches(track,old) ? old : null;
    const due = !record || (record.retryAt && clock()>=record.retryAt);
    return {record,job:writable && due ? job : null};
  }

  function enqueue(jobs,onRow = () => {}) {
    for (const job of jobs) {
      if (active?.key === job.key && active.fingerprint === job.fingerprint) continue;
      pending.set(job.key,job);
    }
    if (!running && pending.size) running = Promise.resolve().then(async () => {
      while (pending.size && writable) {
        active = pending.values().next().value;
        pending.delete(active.key);
        try {
          const row = await classifyRecording(active,inspect,pick);
          if (identity(active.track,active.pool)?.fingerprint !== active.fingerprint) continue;
          const next = new Map(cache); next.set(active.key,row);
          writeJsonAtomic(filename,[...next.values()]);
          cache = next;
          onRow(active,row);
        } catch { console.warn("[music-ingest] track analysis or persistence failed"); }
        finally { active = null; }
      }
    }).finally(()=>{ running = null; if (pending.size && writable) enqueue([],onRow); });
    return running;
  }
  return { lookup,enqueue,status:()=>({pending:pending.size+Number(!!active),cached:cache.size}) };
}

module.exports = { beatTempo, inspectAudio, metadataRoles, classifyRecording, createMusicIngest };
