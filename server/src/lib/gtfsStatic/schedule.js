'use strict';

const { DateTime } = require('luxon');
const mongoose = require('mongoose');
const GtfsVersion = require('../../models/GtfsVersion');
const GtfsRoute = require('../../models/GtfsRoute');
const GtfsStop = require('../../models/GtfsStop');
const GtfsCalendarDate = require('../../models/GtfsCalendarDate');
const GtfsTrip = require('../../models/GtfsTrip');
const GtfsStopTime = require('../../models/GtfsStopTime');
const { gtfsToUtc } = require('./timeUtils');

/**
 * Get the ObjectId of the currently active GtfsVersion for a given mode.
 * Returns null if no active version exists.
 *
 * @param {'rail'|'bus'} [mode='rail']
 */
async function getActiveVersionId(mode = 'rail') {
  const v = await GtfsVersion.findOne({ status: 'active', mode }).sort({ loadedAt: -1 }).lean();
  return v ? v._id : null;
}

/**
 * Return all active service_ids for the given local date.
 *
 * WMATA's GTFS feed uses calendar_dates-only (no calendar.txt):
 *   - exception_type=1 → service IS running on this date
 *   - exception_type=2 → service is NOT running (removal from a base schedule)
 *
 * @param {string} localDateStr  "YYYY-MM-DD"
 * @param {mongoose.Types.ObjectId} [versionId]  defaults to active version
 * @param {'rail'|'bus'} [mode='rail']
 * @returns {Promise<string[]>}
 */
async function getActiveServiceIds(localDateStr, versionId, mode = 'rail') {
  const vid = versionId || (await getActiveVersionId(mode));
  if (!vid) return [];

  // Convert "YYYY-MM-DD" → "YYYYMMDD" for GTFS date field
  const gtfsDate = localDateStr.replace(/-/g, '');

  const entries = await GtfsCalendarDate.find({
    version: vid,
    date: gtfsDate,
  }).lean();

  const added = new Set();
  const removed = new Set();
  for (const e of entries) {
    if (e.exceptionType === 1) added.add(e.serviceId);
    else if (e.exceptionType === 2) removed.add(e.serviceId);
  }
  for (const id of removed) added.delete(id);

  return [...added];
}

/**
 * Return all scheduled departures at a station for a given date,
 * sorted by departureSec ascending.
 *
 * @param {string} wmataCode   legacy station code, e.g. "A01"
 * @param {string} localDateStr  "YYYY-MM-DD"
 * @param {mongoose.Types.ObjectId} [versionId]
 * @param {'rail'|'bus'} [mode='rail']
 * @returns {Promise<Array<{tripId,lineCode,routeId,headsign,direction,departureSec,departureTimeUtc}>>}
 */
async function getScheduledDepartures(wmataCode, localDateStr, versionId, mode = 'rail') {
  const vid = versionId || (await getActiveVersionId(mode));
  if (!vid) return [];

  // Find all stops matching this wmataCode
  const stops = await GtfsStop.find({ version: vid, wmataCode }).lean();
  if (stops.length === 0) return [];

  const stopIds = stops.map(s => s.stopId);

  // Get active service IDs
  const serviceIds = await getActiveServiceIds(localDateStr, vid);
  if (serviceIds.length === 0) return [];

  // Find trips at these stops
  const stopTimes = await GtfsStopTime.find({
    version: vid,
    stopId: { $in: stopIds },
  }).lean();

  if (stopTimes.length === 0) return [];

  const tripIds = [...new Set(stopTimes.map(st => st.tripId))];

  // Filter trips to those in active service
  const trips = await GtfsTrip.find({
    version: vid,
    tripId: { $in: tripIds },
    serviceId: { $in: serviceIds },
  }).lean();

  if (trips.length === 0) return [];

  const activeTripIds = new Set(trips.map(t => t.tripId));

  // Build route lineCode lookup
  const routeIds = [...new Set(trips.map(t => t.routeId))];
  const routes = await GtfsRoute.find({ version: vid, routeId: { $in: routeIds } }).lean();
  const routeLineCode = Object.fromEntries(routes.map(r => [r.routeId, r.lineCode]));

  // Build trip lookup
  const tripMap = Object.fromEntries(trips.map(t => [t.tripId, t]));

  // Build departures
  const departures = [];
  for (const st of stopTimes) {
    if (!activeTripIds.has(st.tripId)) continue;
    const trip = tripMap[st.tripId];
    departures.push({
      tripId: st.tripId,
      lineCode: routeLineCode[trip.routeId] || trip.routeId,
      routeId: trip.routeId,
      headsign: trip.tripHeadsign,
      direction: trip.directionId,
      departureSec: st.departureSec,
      departureTimeUtc: gtfsToUtc(localDateStr, st.departureSec),
    });
  }

  departures.sort((a, b) => a.departureSec - b.departureSec);
  return departures;
}

/**
 * Return all stop_times for a trip, with absolute UTC times, sorted by sequence.
 *
 * @param {string} tripId
 * @param {string} localDateStr  "YYYY-MM-DD"
 * @param {mongoose.Types.ObjectId} [versionId]
 * @param {'rail'|'bus'} [mode='rail']
 * @returns {Promise<Array<{stopId,stopSequence,arrivalSec,departureSec,departureTimeUtc}>>}
 */
async function getTripSchedule(tripId, localDateStr, versionId, mode = 'rail') {
  const vid = versionId || (await getActiveVersionId(mode));
  if (!vid) return [];

  const stopTimes = await GtfsStopTime.find({ version: vid, tripId })
    .sort({ stopSequence: 1 })
    .lean();

  return stopTimes.map(st => ({
    stopId: st.stopId,
    stopSequence: st.stopSequence,
    arrivalSec: st.arrivalSec,
    departureSec: st.departureSec,
    departureTimeUtc: gtfsToUtc(localDateStr, st.departureSec),
  }));
}

/**
 * Return all active trips for a route/line on the given date.
 *
 * @param {string} lineCode  e.g. "RD"
 * @param {string} localDateStr  "YYYY-MM-DD"
 * @param {mongoose.Types.ObjectId} [versionId]
 * @param {'rail'|'bus'} [mode='rail']
 * @returns {Promise<Array<{tripId,routeId,serviceId,directionId,tripHeadsign}>>}
 */
async function getScheduledTripsInService(lineCode, localDateStr, versionId, mode = 'rail') {
  const vid = versionId || (await getActiveVersionId(mode));
  if (!vid) return [];

  const routes = await GtfsRoute.find({ version: vid, lineCode }).lean();
  if (routes.length === 0) return [];

  const routeIds = routes.map(r => r.routeId);
  const serviceIds = await getActiveServiceIds(localDateStr, vid);
  if (serviceIds.length === 0) return [];

  const trips = await GtfsTrip.find({
    version: vid,
    routeId: { $in: routeIds },
    serviceId: { $in: serviceIds },
  }).lean();

  return trips.map(t => ({
    tripId: t.tripId,
    routeId: t.routeId,
    serviceId: t.serviceId,
    directionId: t.directionId,
    tripHeadsign: t.tripHeadsign,
  }));
}

// ── Trip windows ─────────────────────────────────────────────────────────────
// A version's stop_times never change after load, so the per-trip span aggregation
// (~24k rail trips, ~0.7 s) is cached per version; the service-date filter is cached
// per (version, serviceDate). pruneTripWindowCache() drops versions no longer in use.

/** versionId → Promise<Map<tripId, span>> */
const tripSpanCache = new Map();
/** `${versionId}|${serviceDate}` → Promise<window[]> */
const tripWindowCache = new Map();

function toObjectId(vid) {
  return vid instanceof mongoose.Types.ObjectId ? vid : new mongoose.Types.ObjectId(String(vid));
}

function cached(map, key, load) {
  if (!map.has(key)) {
    const p = load();
    map.set(key, p);
    p.catch(() => map.delete(key)); // never cache a failure
  }
  return map.get(key);
}

/** One aggregation per version: first departure / last arrival per trip, plus trip + route metadata. */
function loadTripSpans(versionId) {
  const vid = toObjectId(versionId);
  return cached(tripSpanCache, String(vid), async () => {
    const [spans, trips, routes] = await Promise.all([
      GtfsStopTime.aggregate([
        { $match: { version: vid } },
        { $group: { _id: '$tripId', startSec: { $min: '$departureSec' }, endSec: { $max: '$arrivalSec' } } },
      ]).allowDiskUse(true),
      GtfsTrip.find({ version: vid }, { tripId: 1, routeId: 1, serviceId: 1, directionId: 1, tripHeadsign: 1 }).lean(),
      GtfsRoute.find({ version: vid }, { routeId: 1, lineCode: 1 }).lean(),
    ]);
    const lineOf = new Map(routes.map(r => [r.routeId, r.lineCode]));
    const tripOf = new Map(trips.map(t => [t.tripId, t]));
    const out = new Map();
    for (const s of spans) {
      const t = tripOf.get(s._id);
      if (!t || s.startSec == null || s.endSec == null) continue;
      out.set(s._id, {
        tripId: s._id,
        routeId: t.routeId,
        lineCode: lineOf.get(t.routeId) || null,
        directionId: t.directionId ?? null,
        headsign: t.tripHeadsign ?? null,
        serviceId: t.serviceId,
        startSec: s.startSec,
        endSec: s.endSec,
      });
    }
    return out;
  });
}

/**
 * Scheduled window (first departure → last arrival) for every trip running on a service date.
 * Callers wanting everything in progress "now" should ask for yesterday AND today (Eastern):
 * after-midnight trips belong to yesterday's service date with seconds ≥ 86400.
 *
 * @param {'rail'|'bus'} mode
 * @param {string} serviceDate  "YYYY-MM-DD" (agency local date)
 * @param {Array<mongoose.Types.ObjectId|string>} versionIds
 * @returns {Promise<Array<{ key: string, tripId: string, serviceDate: string, versionId: string,
 *   routeId: string, lineCode: string|null, directionId: number|null, headsign: string|null,
 *   startSec: number, endSec: number, start: Date, end: Date }>>}
 *   key is `${tripId}|YYYYMMDD`, matching GTFS-RT trip.tripId + trip.startDate.
 */
async function getTripWindows(mode, serviceDate, versionIds) {
  const lists = await Promise.all(versionIds.map(versionId => {
    const vid = toObjectId(versionId);
    return cached(tripWindowCache, `${vid}|${serviceDate}`, async () => {
      const [spans, serviceIds] = await Promise.all([
        loadTripSpans(vid),
        getActiveServiceIds(serviceDate, vid, mode),
      ]);
      const active = new Set(serviceIds);
      const compact = serviceDate.replace(/-/g, '');
      const windows = [];
      for (const s of spans.values()) {
        if (!active.has(s.serviceId)) continue;
        windows.push({
          key: `${s.tripId}|${compact}`,
          tripId: s.tripId,
          serviceDate,
          versionId: String(vid),
          routeId: s.routeId,
          lineCode: s.lineCode,
          directionId: s.directionId,
          headsign: s.headsign,
          startSec: s.startSec,
          endSec: s.endSec,
          start: gtfsToUtc(serviceDate, s.startSec),
          end: gtfsToUtc(serviceDate, s.endSec),
        });
      }
      return windows;
    });
  }));
  return lists.flat();
}

/** Drop cached spans/windows for versions not in keepVersionIds (deleted or swapped out). */
function pruneTripWindowCache(keepVersionIds) {
  const keep = new Set(keepVersionIds.map(String));
  for (const key of tripSpanCache.keys()) if (!keep.has(key)) tripSpanCache.delete(key);
  for (const key of tripWindowCache.keys()) if (!keep.has(key.split('|')[0])) tripWindowCache.delete(key);
}

/** Exposed for tests. */
function _tripWindowCacheSizes() {
  return { spans: tripSpanCache.size, windows: tripWindowCache.size };
}

module.exports = {
  getActiveVersionId,
  getActiveServiceIds,
  getScheduledDepartures,
  getTripSchedule,
  getScheduledTripsInService,
  getTripWindows,
  pruneTripWindowCache,
  _tripWindowCacheSizes,
};
