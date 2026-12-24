"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function fakeNode() {
  const classes = new Set();
  return {
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
    },
    style: {},
    textContent: "",
    title: "",
    hidden: false,
    src: "",
    removeAttribute(name) { if (name === "src") this.src = ""; },
    appendChild() {},
    replaceChildren() {},
  };
}

test("idle hides music overlay but retains global header; audio, pause, and video states stay separate", () => {
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) elements.set(id, fakeNode());
    return elements.get(id);
  };
  const stage = fakeNode();
  stage.classList.add("radio-idle");
  const context = {
    document: {
      getElementById: el,
      querySelector: selector => selector === ".stage" ? stage : null,
      createElement: () => fakeNode(),
    },
    window: {},
    Intl,
    Date,
    console,
    AbortController,
    setInterval() { return 0; }, // don't start unattended intervals in tests
    setTimeout,
    clearTimeout,
    fetch: async path => ({
      ok: true,
      json: async () => path === "/api/up-next"
        ? {available: false, tracks: []}
        : {available: false},
    }),
  };

  const code = fs.readFileSync(path.join(__dirname, "../../public/app/tv-overlay.js"), "utf8");
  vm.runInNewContext(code, context, { filename: "tv-overlay.js" });
  const render = context.window.renderTvOverlayState;

  render({media:{type:"idle",playerState:""}});
  assert.equal(stage.classList.contains("radio-idle"), true);
  assert.equal(el("upNext").classList.contains("on"), false);
  assert.equal(el("nowExtras").classList.contains("on"), false);

  render({media:{type:"audio",playerState:"playing",ratingKey:"51",durationMs:200000}});
  assert.equal(stage.classList.contains("radio-idle"), false);
  assert.equal(el("upNext").classList.contains("on"), true);
  assert.equal(el("nowExtras").classList.contains("on"), true);

  render({media:{type:"audio",playerState:"paused",ratingKey:"51",durationMs:200000}});
  assert.equal(stage.classList.contains("radio-idle"), false);
  assert.equal(el("upNext").classList.contains("on"), true);

  render({media:{type:"video",playerState:"playing",ratingKey:"video1",playbackId:"video-instance"}});
  assert.equal(stage.classList.contains("radio-idle"), false);
  assert.equal(el("upNext").classList.contains("on"), true, "TV shares the four-cover Up Next strip");
  assert.equal(el("nowExtras").classList.contains("on"), false, "Radio-only progress remains hidden in TV");

  render({media:{type:"idle",playerState:""}});
  assert.equal(stage.classList.contains("radio-idle"), true);
  assert.equal(el("upNext").classList.contains("on"), false);
  assert.equal(el("nowExtras").classList.contains("on"), false);
});

test("idle CSS hides music-only elements and keeps RSVP logo, clock and weather", () => {
  const css = fs.readFileSync(path.join(__dirname, "../../public/tv-refined.css"), "utf8");
  assert.doesNotMatch(css, /\.stage\.radio-idle\s+\.header\s+\.(?:brand|weatherWidget)/);
  assert.match(css, /\.stage\.radio-idle\s+\.nowCard/);
  assert.match(css, /\.stage\.radio-idle\s+\.nowExtras/);
  assert.match(css, /\.stage\.radio-idle\s+\.upNext/);
});

test("4:3 backdrop uses one decoded video, skips widescreen, and resets on channel change", () => {
  const elems = new Map(), stage = fakeNode();
  const el = id => { if (!elems.has(id)) elems.set(id,fakeNode()); return elems.get(id); };
  const video = el("musicVideo"), canvas = el("videoBackdrop"), draws = [];
  const intervals = new Map(); let next = 0;
  video.videoWidth = 640; video.videoHeight = 480;
  video.readyState = 2; video.currentTime = 5;
  canvas.width = 240; canvas.height = 135;
  canvas.getContext = () => ({ drawImage(...args) { draws.push(args); } });
  const context = {
    document: {getElementById:el,querySelector:()=>stage},
    window:{}, Date, console,
    setInterval(fn) { const n=++next; intervals.set(n,fn); return n; },
    clearInterval(n) { intervals.delete(n); },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,"../../public/app/background.js"),"utf8"),context);
  vm.runInContext("_inMusicMode=true; _cleanupToken=1; _startVideoBackdrop(1);",context);
  assert.equal(stage.classList.contains("videoPillarbox"),true);
  assert.deepEqual(draws[0],[video,0,60,640,360,0,0,240,135]);
  assert.equal(intervals.size,1);
  for (const fn of intervals.values()) fn();
  assert.equal(draws.length,1,"paused frame is not repeatedly sampled");
  video.currentTime=6;
  for (const fn of intervals.values()) fn();
  assert.equal(draws.length,2);
  vm.runInContext("_stopVideoBackdrop()",context);
  assert.equal(stage.classList.contains("videoPillarbox"),false);
  assert.equal(intervals.size,0);
  video.videoWidth=852; video.videoHeight=480;
  vm.runInContext("_startVideoBackdrop(1)",context);
  assert.equal(intervals.size,0,"widescreen or baked-in panels are untouched");
  assert.equal(stage.classList.contains("videoPillarbox"),false);
});

test("current art holds the fallback while loading and never displays a failed image", () => {
  const elems=new Map();
  const el=id=>{if(!elems.has(id)) elems.set(id,fakeNode());return elems.get(id);};
  const img=el("artImg"), ph=el("ph");
  img.getAttribute=k=>k==="src"?img.src:null;
  img.naturalWidth=0;
  const context=vm.createContext({document:{getElementById:el},window:{},console});
  vm.runInContext(fs.readFileSync(path.join(__dirname,"../../public/app/player.js"),"utf8"),context);
  vm.runInContext('_setArt("/video-cover/one")',context);
  assert.equal(ph.style.display,"grid"); assert.equal(img.style.display,"none");
  img.naturalWidth=250; img.onload();
  assert.equal(ph.style.display,"none"); assert.equal(img.style.display,"block");
  img.naturalWidth=0;
  vm.runInContext('_setArt("/video-cover/two")',context);
  assert.equal(img.style.display,"none"); assert.equal(ph.style.display,"grid");
  img.onerror();
  assert.equal(img.style.display,"none"); assert.equal(ph.style.display,"grid");
});
