"use strict";

const fs = require("node:fs");
const path = require("node:path");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The presentation identity never changes the source file or DJ profile.
// Parentheses belonging to a song or remix are retained, while pool flags are not.
const poolSuffix = /(?:\s*\((?:clean|dirty|explicit|club|request|radio edit|album version|main|intro(?: clean| dirty)?|quick hit(?: clean| dirty)?|extended|qh)\))+(?:\s*[- ]\d+)?\s*$/i;
function cleanTitle(value) { return String(value || "").replace(poolSuffix, "").replace(/\s{2,}/g," ").trim(); }
function labelsForVideo(file, tagTitle = "", tagArtist = "") {
  const base = path.basename(String(file || "").replace(/\\/g,"/")).replace(/\.[^.]+$/, "");
  const i = base.indexOf(" - ");
  const artist = i > 0 ? base.slice(0,i).trim() : String(tagArtist || "").trim();
  const lookupTitle = cleanTitle(i > 0 ? base.slice(i+3) : tagTitle || base);
  return { artist, title:lookupTitle || "Video", lookupTitle };
}
const normal = value => String(value || "").normalize("NFKD").toLowerCase().replace(/\p{M}/gu,"").replace(/[\u0027\u2019]/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim();
const lead = value => String(value || "").split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i)[0].trim();
function titleKey(value, artist) {
  const t = normal(cleanTitle(value));
  return normal(artist) === "fat joe" && t === "whats love" ? "whats luv" : t;
}
const fileKey = file => path.basename(String(file || "").replace(/\\/g,"/")).normalize("NFKC").toLowerCase();
function readVideoMediaManifest(filename) {
  const entries = new Map(), ambiguous = new Set();
  let target = -16, ceiling = -1.5;
  try {
    if (fs.existsSync(filename)) {
      const data = JSON.parse(fs.readFileSync(filename,"utf8"));
      if (data.version !== 1) throw Error("unsupported version");
      if (Number.isFinite(data.targetLufs) && data.targetLufs >= -23 && data.targetLufs <= -10) target = data.targetLufs;
      if (Number.isFinite(data.peakCeilingDb) && data.peakCeilingDb >= -6 && data.peakCeilingDb <= 0) ceiling = data.peakCeilingDb;
      for (const row of Array.isArray(data.files) ? data.files : []) {
        const key = fileKey(row.file);
        if (!key || ambiguous.has(key)) continue;
        if (entries.has(key)) { entries.delete(key); ambiguous.add(key); continue; }
        entries.set(key,row);
      }
    }
  } catch (e) { console.warn("[video-media] measurements unavailable:",e.message); entries.clear(); }
  return {
    metadata(file) {
      const m = entries.get(fileKey(file))?.metadata;
      return m && UUID.test(m.releaseGroup) && m.album && m.title ? m : null;
    },
    volume(file,bytes) {
      const row = entries.get(fileKey(file));
      if (!row || !Number.isSafeInteger(bytes) || bytes !== row.bytes || !Number.isFinite(row.lufs) || !Number.isFinite(row.truePeak)) return 1;
      const gain = Math.min(0,target-row.lufs,ceiling-row.truePeak);
      return Math.pow(10,gain/20);
    },
  };
}

// Select only a matching recording and a unique official original album.
// Compilations and equally plausible releases are not artwork evidence.
function resolveRecording(recordings, labels) {
  const a = normal(lead(labels.artist)), t = titleKey(labels.lookupTitle,a);
  if (!a || !t) return null;
  const groups = new Map();
  for (const rec of recordings || []) {
    const first = rec["artist-credit"]?.[0];
    if (!first || ![first.name,first.artist?.name].some(x=>normal(x)===a) || titleKey(rec.title,a)!==t) continue;
    for (const release of rec.releases || []) {
      const group=release["release-group"];
      if (!group || !UUID.test(group.id) || !group.title || release.status!=="Official" ||
          (group["secondary-types"]||[]).length || !["Album","Single"].includes(group["primary-type"])) continue;
      const date=group["first-release-date"] || release.date || "";
      const old=groups.get(group.id);
      if (!old || (date && (!old.date || date<old.date))) groups.set(group.id,{title:cleanTitle(rec.title),album:group.title,releaseGroup:group.id,date,type:group["primary-type"]});
    }
  }
  const albums=[...groups.values()].filter(x=>x.type==="Album");
  const candidates=albums.length?albums:[...groups.values()];
  // Don't choose a random cover from unrelated or competing reissues.
  if (candidates.length!==1) return null;
  const {title,album,releaseGroup}=candidates[0];
  return {title,album,releaseGroup};
}

// Apple Search returns public catalog metadata. Never request preview audio or
// use a cover from a different artist or a different recording.
function appleArtUrl(value) {
  try {
    const url=new URL(value);
    if (url.protocol!=="https:" || !/^is\d+-ssl\.mzstatic\.com$/i.test(url.hostname) ||
        url.port || url.username || url.password || !url.pathname.startsWith("/image/thumb/")) return "";
    return url.href;
  } catch (_) { return ""; }
}
const stripYear = value => cleanTitle(value).replace(/\s+['’]\d{2}\s*$/,"");
const appleTitle = (value,artist) => titleKey(stripYear(value).replace(/\s*[([](?:feat\.?|ft\.?|featuring)\s+[^)\]]+[)\]]/ig,""),artist)
  .replace(/\band\b/g,"").replace(/\s+/g," ").trim();
function resolveAppleRecording(results,labels) {
  const a=normal(lead(labels.artist)), t=appleTitle(labels.lookupTitle,a);
  if (!a || !t) return null;
  const matching=(results||[]).filter(rec=>{
    if (rec.wrapperType && rec.wrapperType!=="track") return false;
    const name=String(rec.artistName||"");
    const first=name.split(/,\s+|\s+&\s+|\s+and\s+/i)[0];
    return [name,first].some(x=>normal(x)===a) && appleTitle(rec.trackName,a)===t &&
      typeof rec.collectionName==="string" && !!appleArtUrl(rec.artworkUrl100);
  });
  const original=matching.filter(rec=>{
    if (/\b(?:greatest hits|best of|essential|anthology|compilation|DJ mix|mixed by)\b/i.test(rec.collectionName)) return false;
    // A song may appear on a DJ compilation even when its recording artist matches.
    // Where Apple provides the collection artist, require the original lead or
    // matching collaborative credit before trusting the collection artwork.
    const collection=String(rec.collectionArtistName||"");
    if (rec.collectionArtistId && rec.artistId && rec.collectionArtistId===rec.artistId) return true;
    if (!collection) return true;
    const first=collection.split(/,\s+|\s+&\s+|\s+and\s+/i)[0];
    return [collection,first,lead(collection)].some(x=>normal(x)===a);
  });
  const byAlbum=new Map();
  for (const rec of original) {
    const album=rec.collectionName;
    const key=normal(album.replace(/\s*\((?:[^)]*(?:edition|deluxe|expanded|remastered)[^)]*)\)\s*$/i,""));
    const rank=/-\s*(?:single|ep)$/i.test(album)?2:/\b(?:edition|deluxe|expanded|remastered|anniversary)\b/i.test(album)?1:0;
    const old=byAlbum.get(key);
    if (!old || rank<old.rank) byAlbum.set(key,{rec,rank});
  }
  const albumCandidates=[...byAlbum.values()].filter(x=>x.rank<2);
  const baseAlbums=albumCandidates.filter(x=>x.rank===0);
  const singles=[...byAlbum.values()].filter(x=>x.rank===2);
  const picked=baseAlbums.length===1?baseAlbums[0]:albumCandidates.length===1?albumCandidates[0]:singles.length===1?singles[0]:null;
  if (!picked) return null;
  const rec=picked.rec;
  return { title:stripYear(labels.lookupTitle), album:rec.collectionName.replace(/\s*-\s*Single$/i," (Single)"),
    artwork:appleArtUrl(rec.artworkUrl100).replace(/\/100x100bb\.(jpg|png)$/i,"/400x400bb.$1") };
}

// Public recording metadata only: no audio, file paths or playback requests.
// One in-flight lookup; respect the Apple Search API's approximate 20/min limit.
function createExternalMetadata({fetchImpl=fetch,clock=Date.now}={}) {
  const cache = new Map();
  let busy=false,nextAt=0,revision=0;
  function find(labels) {
    const artist=lead(labels.artist), title=labels.lookupTitle;
    if (!artist || !title) return null;
    const key=JSON.stringify([normal(artist),titleKey(title,artist)]);
    const old=cache.get(key);
    if (old && old.until>clock()) return old.value;
    if (busy || clock()<nextAt) return null;
    const quoted = x => '"' + String(x).replace(/["\\]/g, "\\$&") + '"';
    busy=true;nextAt=clock()+3100;
    void (async()=>{
      // Apple has strong exact commercial-release coverage; MusicBrainz remains
      // available when Apple returns no unambiguous matching recording.
      const apple=new URL("https://itunes.apple.com/search");
      apple.searchParams.set("term",artist+" "+stripYear(title));
      apple.searchParams.set("entity","song");apple.searchParams.set("country","US");apple.searchParams.set("limit","12");
      try {
        const response=await fetchImpl(apple,{headers:{"Accept":"application/json"},signal:AbortSignal.timeout(7000),redirect:"error"});
        if (response.ok) {
          const result=resolveAppleRecording((await response.json()).results,labels);
          if (result) return result;
        }
      } catch (_) {}
      const url=new URL("https://musicbrainz.org/ws/2/recording/");
      url.searchParams.set("query","recording:"+quoted(title)+" AND artist:"+quoted(artist));
      url.searchParams.set("fmt","json");url.searchParams.set("limit","25");
      const response=await fetchImpl(url,{headers:{"User-Agent":"RSVP-Radio/1.0 (https://github.com/JNHolman/rsvp-radio)","Accept":"application/json"},signal:AbortSignal.timeout(5000),redirect:"error"});
      if (!response.ok) throw Error("metadata_http_"+response.status);
      const body=await response.json();
      return resolveRecording(body.recordings,labels);
    })().then(value=>cache.set(key,{value,until:clock()+(value?86400000:600000)}))
      .catch(()=>{cache.set(key,{value:null,until:clock()+600000});nextAt=Math.max(nextAt,clock()+60000);})
      .finally(()=>{busy=false;if(cache.size>512)cache.delete(cache.keys().next().value);revision++;});
    return null;
  }
  return {find,revision:()=>revision};
}

module.exports={labelsForVideo,readVideoMediaManifest,resolveRecording,resolveAppleRecording,appleArtUrl,createExternalMetadata,UUID};
