"use strict";

/**
 * Admin control integration tests.
 *  - /admin/top-songs returns played + struck rankings
 *  - /admin/lights/* proxies through to the lights service (so admin works
 *    from any LAN device, not just the Pi-local browser)
 */

const test   = require("node:test");
const assert = require("node:assert/strict");
const fs     = require("node:fs");
const os     = require("node:os");
const path   = require("node:path");
const http   = require("node:http");
const { makePublicDir, startServer } = require("../helpers/server-test-helper");

// ── /admin/top-songs ─────────────────────────────────────────────────────────

test("/admin/top-songs returns empty arrays when no skip data", async () => {
  const server = await startServer({
    PUBLIC_DIR:     makePublicDir({ withAssets: true }),
    SKIP_DATA_PATH: "/tmp/rsvp-nonexistent-" + Date.now() + ".json",
  });
  try {
    const r = await fetch(`${server.baseUrl}/admin/top-songs`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body, { topPlayed: [], topStruck: [] });
  } finally {
    await server.stop();
  }
});

test("/admin/top-songs: topPlayed sorted desc by plays, capped at 10", async () => {
  const skipPath = path.join(os.tmpdir(), `rsvp-skip-${Date.now()}.json`);
  // Plant 12 entries with varying plays.
  const data = {};
  for (let i = 1; i <= 12; i++) {
    data[String(i)] = {
      ratingKey: String(i),
      title:     `Song ${i}`,
      artist:    `Artist ${i}`,
      plays:     i * 2, // 2, 4, 6, ... 24
      strikes:   0,
      softStrikes: 0,
      history:   [],
    };
  }
  fs.writeFileSync(skipPath, JSON.stringify(data));
  const server = await startServer({
    PUBLIC_DIR:     makePublicDir({ withAssets: true }),
    SKIP_DATA_PATH: skipPath,
  });
  try {
    const r = await fetch(`${server.baseUrl}/admin/top-songs`);
    const body = await r.json();
    assert.equal(body.topPlayed.length, 10, "topPlayed capped at 10");
    assert.equal(body.topPlayed[0].plays, 24, "sorted desc — highest first");
    assert.equal(body.topPlayed[9].plays, 6,  "tenth entry has plays:6");
    // Songs with 0 plays excluded
    for (const t of body.topPlayed) assert.ok(t.plays > 0);
  } finally {
    await server.stop();
    fs.rmSync(skipPath, { force: true });
  }
});

test("/admin/top-songs: topStruck sorted desc by strikes, capped at 10, excludes zero-strike", async () => {
  const skipPath = path.join(os.tmpdir(), `rsvp-skip-${Date.now()}.json`);
  const data = {};
  // 5 with strikes, 3 with only soft, 4 clean.
  for (let i = 1; i <= 5;  i++) data[`s${i}`]  = { ratingKey: `s${i}`,  title: `Strike ${i}`,  artist: "X", plays: 0, strikes: i,   softStrikes: 0, history: [] };
  for (let i = 1; i <= 3;  i++) data[`ss${i}`] = { ratingKey: `ss${i}`, title: `SoftOnly ${i}`, artist: "X", plays: 0, strikes: 0,   softStrikes: 0.5, history: [] };
  for (let i = 1; i <= 4;  i++) data[`c${i}`]  = { ratingKey: `c${i}`,  title: `Clean ${i}`,    artist: "X", plays: 5, strikes: 0,   softStrikes: 0, history: [] };
  fs.writeFileSync(skipPath, JSON.stringify(data));
  const server = await startServer({
    PUBLIC_DIR:     makePublicDir({ withAssets: true }),
    SKIP_DATA_PATH: skipPath,
  });
  try {
    const r = await fetch(`${server.baseUrl}/admin/top-songs`);
    const body = await r.json();
    // 5 with strikes + 3 soft-only = 8 entries
    assert.equal(body.topStruck.length, 8, "8 entries with any strikes");
    assert.equal(body.topStruck[0].strikes, 5, "highest strikes first");
    // Clean songs excluded
    for (const t of body.topStruck) {
      assert.ok(t.strikes > 0 || t.softStrikes > 0, "no fully-clean songs in topStruck");
    }
  } finally {
    await server.stop();
    fs.rmSync(skipPath, { force: true });
  }
});

// ── /admin/lights/* proxy ────────────────────────────────────────────────────

async function startLightsStub({ initiallyOn = true, appColorTakeover = false } = {}) {
  const calls = [];
  let physicalOn = initiallyOn;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      calls.push({ method: req.method, path: req.url, body, at: Date.now() });
      if (req.method === "POST" && req.url === "/on") physicalOn = true;
      if (req.method === "POST" && req.url === "/off") physicalOn = false;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET" && req.url === "/power") {
        res.end(JSON.stringify({ ok: true, on: physicalOn, appColorTakeover }));
      } else {
        res.end(JSON.stringify({ ok: true, mock: true }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    calls,
    setPhysicalOn(on) { physicalOn = !!on; },
    async stop() { await new Promise((r) => server.close(r)); },
  };
}

test("/admin/lights/on forwards to lights service", async () => {
  const lights = await startLightsStub();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    const r = await fetch(`${server.baseUrl}/admin/lights/on`, { method: "POST" });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok,     true);
    assert.equal(body.action, "on");
    assert.ok(lights.calls.some((c) => c.path === "/on"), "lights stub received /on");
  } finally {
    await server.stop();
    await lights.stop();
  }
});

test("/admin/lights/off forwards to lights service", async () => {
  const lights = await startLightsStub();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    const r = await fetch(`${server.baseUrl}/admin/lights/off`, { method: "POST" });
    assert.equal(r.status, 200);
    assert.ok(lights.calls.some((c) => c.path === "/off"));
  } finally {
    await server.stop();
    await lights.stop();
  }
});

test("/admin/lights/mode/:mode forwards correct path", async () => {
  const lights = await startLightsStub();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    const r = await fetch(`${server.baseUrl}/admin/lights/mode/rnb`, { method: "POST" });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.action, "mode/rnb");
    assert.ok(lights.calls.some((c) => c.path === "/mode/rnb"));
  } finally {
    await server.stop();
    await lights.stop();
  }
});

test("/admin/lights/mode/:mode rejects invalid mode with 400", async () => {
  const lights = await startLightsStub();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    const r = await fetch(`${server.baseUrl}/admin/lights/mode/notreal`, { method: "POST" });
    assert.equal(r.status, 400);
    assert.ok(
      !lights.calls.some((c) => c.path === "/mode/notreal"),
      "invalid mode must never be forwarded to the lights service",
    );
  } finally {
    await server.stop();
    await lights.stop();
  }
});

test("automatic Hue color matches the dynamic solar schedule without changing programming", async () => {
  const lights = await startLightsStub();
  const startedAt = Date.now();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    // Startup reconciles the light without waiting for a 30s poll.
    for (let i = 0; i < 40 && !lights.calls.some(c => c.path === "/ambient"); i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const ambient = lights.calls.find(c => c.path === "/ambient");
    assert.ok(ambient, "background-matched ambient intent reaches Hue");
    const phase = (await (await fetch(`${server.baseUrl}/api/solar-state`)).json()).phase;
    const payload = JSON.parse(ambient.body);
    const { lightingTarget, FADE_MS } = require("../../intelligence/lighting-cadence");
    // The server chose the target between startup and the recorded Hue request.
    // Accept either endpoint of that short interval in case a hold expires.
    const expected = [startedAt, ambient.at].map(at => lightingTarget("auto", phase, at));
    assert.ok(Array.isArray(payload.xy) && payload.xy.length === 2 && payload.xy.every(Number.isFinite));
    assert.ok(expected.some(target =>
      Math.hypot(payload.xy[0] - target.xy[0], payload.xy[1] - target.xy[1]) < 0.01 &&
      Math.abs(payload.bri - target.bri) <= 1), "dynamic scheduled color reaches Hue");
    assert.equal(payload.durMs, FADE_MS);

    // A human-selected Hue scene must not be overridden by an automatic sync.
    const override = await fetch(`${server.baseUrl}/admin/lights/mode/rnb`, { method: "POST" });
    assert.equal(override.status, 200);
    const before = lights.calls.filter(c => c.path === "/ambient").length;
    await fetch(`${server.baseUrl}/admin/automation/start`, { method: "POST" });
    assert.equal(lights.calls.filter(c => c.path === "/ambient").length, before);
    assert.ok(lights.calls.some(c => c.path === "/mode/rnb"));
  } finally {
    await server.stop();
    await lights.stop();
  }
});

test("/admin/lights/* returns 502 when lights service is down", async () => {
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: "http://127.0.0.1:1", // unreachable port
  });
  try {
    const r = await fetch(`${server.baseUrl}/admin/lights/on`, { method: "POST" });
    assert.equal(r.status, 502);
    const body = await r.json();
    assert.equal(body.ok, false);
  } finally {
    await server.stop();
  }
});

test("/features updates analyzer health without music-driven Hue writes", async () => {
  const lights = await startLightsStub();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    const featureRes = await fetch(`${server.baseUrl}/features`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bass: 0.72, energy: 0.44 }),
    });
    assert.equal(featureRes.status, 200);

    // Allow the legacy asynchronous signal path time to fire, if reintroduced.
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!lights.calls.some((c) => c.path === "/signal"), "analyzer telemetry must not control Hue");

    const health = await (await fetch(`${server.baseUrl}/health`)).json();
    assert.equal(health.analyzer.fresh, true);
    assert.ok(Number.isFinite(health.analyzer.ageMs));
  } finally {
    await server.stop();
    await lights.stop();
  }
});
test("six club scenes send Hue colors independently of the music schedule", async () => {
  const lights = await startLightsStub();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    const beforeMusic = (await (await fetch(`${server.baseUrl}/state`)).json()).mode;
    const chosen = await fetch(`${server.baseUrl}/admin/lights/scene/the-tunnel`, { method: "POST" });
    assert.equal(chosen.status, 200);
    const body = await chosen.json();
    assert.equal(body.scene, "the-tunnel");
    const afterMusic = (await (await fetch(`${server.baseUrl}/state`)).json()).mode;
    assert.deepEqual(afterMusic, beforeMusic, "lighting scene must not change Radio/TV mode");
    assert.ok(lights.calls.some(c => c.path === "/ambient"), "club uses Hue ambient color endpoint");
    const before = lights.calls.filter(c => c.path === "/mode/rap").length;
    await fetch(`${server.baseUrl}/admin/automation/stop`, { method: "POST" });
    assert.equal(lights.calls.filter(c => c.path === "/mode/rap").length, before,
      "music mode must not override selected Hue scene");
    const state = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(state.configHealth.hue.manualScene, "the-tunnel");
    assert.equal(state.configHealth.hue.manualExpiresAt, 0);
    const automatic = await fetch(`${server.baseUrl}/admin/lights/auto`, { method: "POST" });
    assert.equal(automatic.status, 200);
    const after = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(after.configHealth.hue.manualScene, "");
  } finally {
    await server.stop();
    await lights.stop();
  }
});

test("Hue app power-off is never overridden by startup, Auto or scene selection", async () => {
  const lights = await startLightsStub({ initiallyOn: false });
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.ok(!lights.calls.some(c => c.path === "/on"), "server boot cannot power on Hue");
    assert.ok(!lights.calls.some(c => c.path === "/ambient"), "off bulb receives no Auto color");
    const scene = await fetch(`${server.baseUrl}/admin/lights/scene/boom-boom-room`, { method: "POST" });
    assert.equal(scene.status, 200);
    assert.ok(!lights.calls.some(c => c.path === "/on" || c.path === "/ambient"));
    const auto = await fetch(`${server.baseUrl}/admin/lights/auto`, { method: "POST" });
    assert.equal(auto.status, 200);
    assert.ok(!lights.calls.some(c => c.path === "/on" || c.path === "/ambient"));
    const on = await fetch(`${server.baseUrl}/admin/lights/on`, { method: "POST" });
    assert.equal(on.status, 200);
    assert.ok(lights.calls.some(c => c.path === "/on"), "explicit Hue On is permitted");
    assert.ok(lights.calls.some(c => c.path === "/ambient"), "light resumes ambience after explicit Hue On");
  } finally {
    await server.stop();
    await lights.stop();
  }
});

test("Hue app power-off after Auto starts stays off even after the app switches it on", async () => {
  const lights = await startLightsStub();
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    lights.setPhysicalOn(false);
    await fetch(`${server.baseUrl}/admin/lights/auto`, { method: "POST" });
    const first = (await (await fetch(`${server.baseUrl}/state`)).json()).configHealth.hue;
    assert.equal(first.externalHueHold, true);
    lights.setPhysicalOn(true);
    const before = lights.calls.filter(c => c.path === "/ambient").length;
    await fetch(`${server.baseUrl}/admin/lights/auto`, { method: "POST" });
    // Explicit Auto is a control action, so may reclaim ownership once on.
    assert.ok(lights.calls.filter(c => c.path === "/ambient").length > before);
    assert.ok(!lights.calls.some(c => c.path === "/on"), "Auto must not send power-on");
  } finally {
    await server.stop();
    await lights.stop();
  }
});

test("Hue color edits alone never hold automatic lighting while the bulb is on", async () => {
  const lights = await startLightsStub({ appColorTakeover: true });
  const server = await startServer({
    PUBLIC_DIR: makePublicDir({ withAssets: true }),
    LIGHTS_URL: lights.baseUrl,
  });
  try {
    const response = await fetch(`${server.baseUrl}/admin/lights/scene/the-tunnel`, { method: "POST" });
    assert.equal(response.status, 200);
    const state = await (await fetch(`${server.baseUrl}/state`)).json();
    assert.equal(state.configHealth.hue.externalHueHold, false);
    assert.equal(state.configHealth.hue.manualScene, "the-tunnel");
    assert.ok(lights.calls.some(c => c.path === "/ambient"));
    assert.ok(!lights.calls.some(c => c.path === "/on"));
  } finally {
    await server.stop();
    await lights.stop();
  }
});
