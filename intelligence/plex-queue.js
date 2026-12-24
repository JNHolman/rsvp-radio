"use strict";

/**
 * Read-only Plex queue extraction for RSVP TV's Up Next panel.
 * Never guesses the next track from a playlist: it only returns verified
 * entries AFTER the active item of the currently reported Plex play queue.
 */
const { XMLParser } = require("fast-xml-parser");
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", processEntities: false });
const validId = (value) => /^\d+$/.test(String(value || "")) ? String(value) : "";
const arr = (v) => v == null ? [] : Array.isArray(v) ? v : [v];
const attr = (v, name) => String(v?.["@_" + name] ?? "");
const str = (v) => v == null ? "" : String(v);

function parseCurrentQueueContext(xml, clientId = "") {
  if (!xml) return null;
  let container;
  try { container = parser.parse(xml)?.MediaContainer; } catch { return null; }
  if (!container) return null;
  const tracks = arr(container.Track);
  const plexamp = tracks.filter((track) => String(attr(track.Player, "product")).toLowerCase() === "plexamp");
  const current = clientId
    ? plexamp.find((track) => [attr(track.Player, "machineIdentifier"), attr(track.Player, "clientIdentifier")].includes(clientId))
    : plexamp[0];
  if (!current) return null;
  const qid = validId(attr(current, "playQueueID") || attr(current.Player, "playQueueID") || attr(container, "playQueueID"));
  if (!qid) return null;
  return {
    queueId: qid,
    itemId: validId(attr(current, "playQueueItemID") || attr(current.Player, "playQueueItemID")),
    ratingKey: validId(attr(current, "ratingKey")),
  };
}

// Plexamp Headless can report its active queue on its local timeline even when
// Plex Media Server /status/sessions is empty during cached playback.
function parseMusicTimeline(xml) {
  if (!xml) return null;
  let container;
  try { container = parser.parse(xml)?.MediaContainer; } catch { return null; }
  const timelines = arr(container?.Timeline);
  const music = timelines.find((item) => attr(item, "type") === "music");
  if (!music) return null;
  const containerKey = attr(music,"containerKey");
  const queueId = validId(attr(music,"playQueueID")) ||
    validId(/^\/playQueues\/(\d+)(?:\?|$)/i.exec(containerKey)?.[1]);
  const ratingKey = validId(attr(music,"ratingKey")) ||
    validId(/^\/library\/metadata\/(\d+)(?:\?|$)/.exec(attr(music,"key"))?.[1]);
  const number = name => /^\d+$/.test(attr(music,name)) ? Number(attr(music,name)) : null;
  return {
    queueId, ratingKey, containerKey, itemId:validId(attr(music,"playQueueItemID")),
    state:attr(music,"state").toLowerCase(), time:number("time"), duration:number("duration"),
    repeat:number("repeat"), shuffle:number("shuffle"), machineIdentifier:attr(music,"machineIdentifier"),
  };
}

function parseTimelineQueueContext(xml) {
  const music = parseMusicTimeline(xml);
  if (!music?.queueId || !music.ratingKey) return null;
  return {queueId:music.queueId,ratingKey:music.ratingKey,itemId:music.itemId};
}

function parseUpcomingQueue(payload, context, limit = 5) {
  const container = payload?.MediaContainer || {};
  if (!context || !Array.isArray(container.Metadata)) return { available: false, tracks: [], reason: "queue_unavailable" };
  const entries = container.Metadata;
  const desiredItem = context.itemId || validId(container.playQueueSelectedItemID);
  let activeIndex = desiredItem
    ? entries.findIndex((track) => validId(track.playQueueItemID) === desiredItem)
    : -1;
  if (activeIndex < 0 && context.ratingKey) {
    activeIndex = entries.findIndex((track) => validId(track.ratingKey) === context.ratingKey);
  }
  if (activeIndex < 0) {
    // A too-small window or stale queue must not become an invented "Up Next".
    return { available: false, tracks: [], reason: "current_track_not_in_queue" };
  }
  const max = Math.min(5, Math.max(1, Number(limit) || 5));
  return {
    available: true,
    tracks: entries.slice(activeIndex + 1, activeIndex + 1 + max).map(track => ({
      title: str(track.title),
      artist: str(track.grandparentTitle || track.originalTitle),
      album: str(track.parentTitle),
      thumb: str(track.thumb || track.parentThumb || track.grandparentThumb),
      ratingKey: validId(track.ratingKey),
    })),
    reason: "",
  };
}
function normalizeManagedQueue(value) {
  const id=validId(value?.id);
  if (!id) return null;
  const auto=[];
  for (const row of Array.isArray(value.auto) ? value.auto : []) {
    const item=validId(row?.id),key=validId(row?.key);
    if (!item || !key || auto.some(r=>r.id===item)) continue;
    auto.push({id:item,key,lane:str(row.lane).slice(0,100)});
  }
  return {id,auto:auto.slice(-12),refreshPending:!!value.refreshPending};
}

module.exports = { parseCurrentQueueContext, parseTimelineQueueContext, parseMusicTimeline, parseUpcomingQueue, normalizeManagedQueue };
