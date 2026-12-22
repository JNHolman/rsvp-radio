"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  parseLanePool,
  buildLaneMap,
  createSteering,
  buildClaudePickFn,
  resolvePickerModel,
  normalizeLaneEvidence,
} = require("../../intelligence/lane-steering");

// ── parseLanePool ───────────────────────────────────────────────────────────

test("parseLanePool: anchor first, then declared lanes", () => {
  const lanes = parseLanePool("Memphis Trap:222, Southern Bounce:333", "Anchor Rap", "111");
  assert.deepEqual(lanes, [
    { name: "Anchor Rap", key: "111" },
    { name: "Memphis Trap", key: "222" },
    { name: "Southern Bounce", key: "333" },
  ]);
});

test("parseLanePool: dedups by ratingKey, anchor wins", () => {
  const lanes = parseLanePool("Dupe:111, Real:222", "Anchor", "111");
  assert.equal(lanes.length, 2);
  assert.equal(lanes[0].key, "111");
});

test("parseLanePool: ratingKey containing colon handled via lastIndexOf", () => {
  const lanes = parseLanePool("Weird:a:b:c", "Anchor", "111");
  assert.equal(lanes[1].name, "Weird:a:b");
  assert.equal(lanes[1].key, "c");
});

test("parseLanePool: empty pool yields anchor only", () => {
  assert.deepEqual(parseLanePool("", "Anchor", "111"), [{ name: "Anchor", key: "111" }]);
});

test("parseLanePool: no anchor + empty pool yields empty", () => {
  assert.deepEqual(parseLanePool("", "Anchor", ""), []);
});

// ── buildLaneMap ──────────────────────────────────────────────────────────────

test("buildLaneMap: assembles four modes from cfg", () => {
  const cfg = {
    PLAYLIST_RAP: "r0", LANE_NAME_RAP: "Trap Anchor", LANES_RAP: "Memphis:r1, Bounce:r2",
    PLAYLIST_RNB: "b0", LANES_RNB: "Slow Jams:b1",
    PLAYLIST_LOFI: "", PLAYLIST_LOUNGE: "",
  };
  const map = buildLaneMap(cfg);
  assert.equal(map.rap.length, 3);
  assert.equal(map.rap[0].name, "Trap Anchor");
  assert.equal(map.rnb.length, 2);
  assert.equal(map.lofi.length, 0);
});

test("buildLaneMap: tolerates missing cfg keys", () => {
  const map = buildLaneMap({});
  assert.equal(map.rap.length, 0);
  assert.equal(map.lofi.length, 0);
});

// ── steering core ─────────────────────────────────────────────────────────────

function rapMap() {
  return { rap: [
    { name: "Trap Anchor", key: "r0" },
    { name: "Memphis", key: "r1" },
    { name: "Bounce", key: "r2" },
  ] };
}

test("steering: one skip below threshold returns null", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2 });
  s.onBoundaryOrModeChange("rap");
  assert.equal(await s.onSkip("rap"), null);
});

test("steering: threshold skips with no pickFn → round-robin step", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2 });
  s.onBoundaryOrModeChange("rap");
  assert.equal(await s.onSkip("rap"), null);
  const next = await s.onSkip("rap");
  assert.equal(next.name, "Memphis");
});

test("steering: clean play resets the streak", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2 });
  s.onBoundaryOrModeChange("rap");
  await s.onSkip("rap");
  s.onCleanPlay();
  assert.equal(await s.onSkip("rap"), null);
});

test("steering: boundary reset returns to anchor", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2 });
  s.onBoundaryOrModeChange("rap");
  await s.onSkip("rap"); await s.onSkip("rap");
  assert.equal(s.currentLane("rap").name, "Memphis");
  s.onBoundaryOrModeChange("rap");
  assert.equal(s.currentLane("rap").name, "Trap Anchor");
});

test("steering: single-lane mode never steers", async () => {
  const s = createSteering({ laneMap: { rnb: [{ name: "Only", key: "b0" }] }, skipThreshold: 2 });
  s.onBoundaryOrModeChange("rnb");
  assert.equal(await s.onSkip("rnb"), null);
  assert.equal(await s.onSkip("rnb"), null);
});

test("steering: walks through all lanes then wraps", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 1 });
  s.onBoundaryOrModeChange("rap");
  assert.equal((await s.onSkip("rap")).name, "Memphis");
  assert.equal((await s.onSkip("rap")).name, "Bounce");
  assert.equal((await s.onSkip("rap")).name, "Trap Anchor"); // wrap
});

// ── model pick path ───────────────────────────────────────────────────────────

test("steering: model pick selects the named lane", async () => {
  const pickFn = async ({ siblingNames }) => {
    assert.ok(siblingNames.includes("Bounce"));
    return "Bounce";
  };
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2, pickFn });
  s.onBoundaryOrModeChange("rap");
  await s.onSkip("rap");
  assert.equal((await s.onSkip("rap")).name, "Bounce");
});

test("steering: model pick is case/space-insensitive", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2, pickFn: async () => "  memphis " });
  s.onBoundaryOrModeChange("rap");
  await s.onSkip("rap");
  assert.equal((await s.onSkip("rap")).name, "Memphis");
});

test("steering: model failure falls back to round-robin", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2, pickFn: async () => { throw new Error("net down"); } });
  s.onBoundaryOrModeChange("rap");
  await s.onSkip("rap");
  assert.equal((await s.onSkip("rap")).name, "Memphis");
});

test("steering: model returning current lane nudges forward", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2, pickFn: async () => "Trap Anchor" });
  s.onBoundaryOrModeChange("rap");
  await s.onSkip("rap");
  assert.notEqual((await s.onSkip("rap")).name, "Trap Anchor");
});

test("steering: model returning unknown name falls back to round-robin", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2, pickFn: async () => "Polka" });
  s.onBoundaryOrModeChange("rap");
  await s.onSkip("rap");
  assert.equal((await s.onSkip("rap")).name, "Memphis");
});

test("steering: snapshot reports active mode + lane counts", () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 3 });
  s.onBoundaryOrModeChange("rap");
  const snap = s.snapshot();
  assert.equal(snap.activeMode, "rap");
  assert.equal(snap.skipThreshold, 3);
  assert.equal(snap.lanesPerMode.rap, 3);
});

// ── buildClaudePickFn ─────────────────────────────────────────────────────────

test("buildClaudePickFn: returns null with no api key (forces round-robin)", () => {
  assert.equal(buildClaudePickFn({ apiKey: "", fetchImpl: () => {} }), null);
});

test("buildClaudePickFn: returns null with no fetch impl", () => {
  assert.equal(buildClaudePickFn({ apiKey: "k", fetchImpl: null }), null);
});

test("buildClaudePickFn: parses model text response", async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ content: [{ type: "text", text: "Memphis" }] }) });
  const pick = buildClaudePickFn({ apiKey: "k", fetchImpl });
  const out = await pick({ mode: "rap", currentLaneName: "Trap Anchor", siblingNames: ["Memphis"], skipCount: 2 });
  assert.equal(out, "Memphis");
});

test("buildClaudePickFn: throws on http error (caller falls back)", async () => {
  const fetchImpl = async () => ({ ok: false, status: 500 });
  const pick = buildClaudePickFn({ apiKey: "k", fetchImpl });
  await assert.rejects(() => pick({ mode: "rap", currentLaneName: "x", siblingNames: ["y"], skipCount: 2 }));
});

test("buildClaudePickFn: aborts a stalled picker request", async () => {
  const pick = buildClaudePickFn({
    apiKey: "test-key",
    timeoutMs: 250,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  });
  await assert.rejects(
    pick({ mode: "rap", currentLaneName: "A", siblingNames: ["B"], skipCount: 2 }),
    /aborted/,
  );
});

test("an in-flight AI decision is invalidated by a mode reset", async () => {
  let finish;
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 1,
    pickFn: () => new Promise(resolve => { finish = resolve; }) });
  s.onBoundaryOrModeChange("rap");
  const decision = s.onSkip("rap", "first");
  s.onBoundaryOrModeChange("rap");
  finish("Bounce");
  assert.equal(await decision, null);
  assert.equal(s.currentLane("rap").name, "Trap Anchor");
});

test("clean playback cancels stale AI and only one decision runs at a time", async () => {
  let finish;
  let calls = 0;
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 1,
    pickFn: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  const decision = s.onSkip("rap", "first");
  assert.equal(await s.onSkip("rap", "second"), null);
  assert.equal(calls, 1);
  s.onCleanPlay();
  finish("Memphis");
  assert.equal(await decision, null);
  assert.equal(s.snapshot().consecutiveSkips, 0);
});

test("caller can prevent a stale automatic selection from committing", async () => {
  let finish;
  let allowed = true;
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 1,
    pickFn: () => new Promise(resolve => { finish = resolve; }) });
  const decision = s.onSkip("rap", "first", { canCommit: () => allowed });
  allowed = false;
  finish("Bounce");
  assert.equal(await decision, null);
  assert.equal(s.currentLane("rap").name, "Trap Anchor");
});

test("AI receives listening evidence and cannot reselect a failed lane while an alternative remains", async () => {
  const seen = [];
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 1,
    pickFn: async (context) => { seen.push(context); return "Trap Anchor"; } });
  assert.equal((await s.onSkip("rap", "a")).name, "Memphis");
  assert.equal((await s.onSkip("rap", "b")).name, "Bounce");
  assert.deepEqual(seen[1].siblingNames, ["Bounce"]);
  assert.equal(seen[1].candidateStats[0].name, "Bounce");
  assert.equal(seen[1].candidateStats[0].plays, 0);
  assert.equal(s.snapshot().picker.lastDecision.source, "fallback");
});

test("duplicate skip does not inflate listening counts", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 2 });
  await s.onSkip("rap", "a");
  await s.onSkip("rap", "a");
  assert.equal(s.snapshot().laneStats["Trap Anchor"].skips, 1);
});

test("Claude deadline includes an unresponsive response body", async () => {
  const pick = buildClaudePickFn({
    apiKey: "test-key",
    timeoutMs: 250,
    fetchImpl: async () => ({ ok: true, json: () => new Promise(() => {}) }),
  });
  await assert.rejects(pick({ mode: "rap", siblingNames: ["Memphis"] }), /aborted/);
});

test("retired Anthropic model is migrated while explicit supported overrides are retained", () => {
  assert.equal(resolvePickerModel(""), "claude-haiku-5-5");
  assert.equal(resolvePickerModel("claude-sonnet-4-5"), "claude-haiku-5-5");
  assert.equal(resolvePickerModel("claude-sonnet-4-5-20250929"), "claude-haiku-5-5");
  assert.equal(resolvePickerModel("claude-sonnet-5-6"), "claude-sonnet-5-6");
});

test("default Claude request uses the migrated model without unsupported temperature", async () => {
  let payload;
  const pick = buildClaudePickFn({
    apiKey: "test-key", model: "claude-sonnet-4-5",
    fetchImpl: async (_url, options) => {
      payload = JSON.parse(options.body);
      return { ok: true, json: async () => ({ content: [{ type: "text", text: "Memphis" }] }) };
    },
  });
  assert.equal(await pick({ mode: "rap", siblingNames: ["Memphis"] }), "Memphis");
  assert.equal(payload.model, "claude-haiku-5-5");
  assert.deepEqual(payload.thinking, { type: "disabled" });
  assert.equal(payload.max_tokens, 128);
  assert.equal(Object.hasOwn(payload, "temperature"), false);
});

test("evidence-guided fallback persists stable playlist keys and restores them after restart", async () => {
  const saved = [];
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 1,
    initialEvidence: { r1: { plays: 1, skips: 8 }, r2: { plays: 8, skips: 1, successfulRuns: 2 } },
    onEvidenceChanged: evidence => saved.push(evidence) });
  assert.equal((await s.onSkip("rap", "old", { observedLaneKey: "r0" })).key, "r2");
  assert.equal(saved.at(-1).r0.skips, 1);
  s.onCleanPlay({ observedLaneKey: "r2" });
  assert.equal(saved.at(-1).r2.plays, 9);
  const restored = createSteering({ laneMap: rapMap(), initialEvidence: saved.at(-1) });
  assert.equal(restored.snapshot().laneStats.Bounce.plays, 9);
  assert.equal(restored.snapshot().laneStats["Trap Anchor"].failedThisSession, false);
  assert.equal(s.snapshot().picker.lastDecision.fallbackReason, "api_key_not_configured");
});

test("durable evidence ignores unknown playlist source and attributes old tracks to their known source", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 1 });
  await s.onSkip("rap", "unknown", { observedLaneKey: "" });
  assert.equal(s.evidence().r0.skips, 0);
  s.onCleanPlay({ observedLaneKey: "r0" });
  assert.equal(s.evidence().r0.plays, 1);
  assert.equal(s.evidence().r1.plays, 0);
  s.onCleanPlay({ observedLaneKey: "" });
  assert.equal(s.evidence().r1.plays, 0);
});

test("persisted malformed evidence is sanitized", () => {
  assert.deepEqual(normalizeLaneEvidence({ r1: { plays: -3, skips: "8", successfulRuns: 2 },
    "bad key": { plays: 1 }, r2: null }), {
    r1: { plays: 0, skips: 0, successfulRuns: 2 },
  });
});

test("provider failure is distinguishable from an invalid choice", async () => {
  const s = createSteering({ laneMap: rapMap(), skipThreshold: 1,
    pickFn: async () => { throw new Error("provider unavailable"); } });
  await s.onSkip("rap", "one");
  assert.equal(s.snapshot().picker.lastDecision.fallbackReason, "provider_error");
});

test("clean plays establish the initial mode before any skip", () => {
  const s = createSteering({ laneMap: rapMap() });
  s.onCleanPlay({ mode: "rap", observedLaneKey: "r0" });
  assert.equal(s.evidence().r0.plays, 1);
  assert.equal(s.snapshot().activeMode, "rap");
});
