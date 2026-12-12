'use strict';
const { DateTime } = require('luxon');

const TZ = 'America/New_York';
const TRACKER_ID = 'railTripTracker';
/** A gap longer than this between recorded cycles breaks coverage (we may have missed vehicles). */
const MAX_CYCLE_GAP_MS = 120 * 1000;
/** Trips must start at least this long after coverage began to be judged missed/late. */
const COVERAGE_LEAD_MS = 2 * 60 * 1000;

/** "YYYY-MM-DD" Eastern service dates for yesterday and today, relative to `now`. */
function serviceDatesAround(now) {
  const today = DateTime.fromJSDate(now, { zone: TZ });
  return [today.minus({ days: 1 }).toISODate(), today.toISODate()];
}

const compact = d => d.replace(/-/g, '');

/**
 * Restart-safe record of which rail trips GTFS-RT has shown, per service date: when each was
 * first listed, first had a train, and first marked CANCELED, plus the schedule version it
 * matched. Writes one bulkWrite per cycle; reads back from Mongo once after a restart.
 *
 * Coverage: missed/late judgements are only valid for trips we were watching from their start.
 * `coverageStart` survives a quick restart (≤ 2 min since the last cycle); anything longer —
 * or a gap that long between cycles — resets it to now.
 *
 * @param {{ Observation: import('mongoose').Model, TrackerState: import('mongoose').Model, logger?: Console }} deps
 */
function createRailTripTracker({ Observation, TrackerState, logger = console }) {
  /** `${tripId}|YYYYMMDD` → observation */
  const obs = new Map();
  let loaded = false;
  let coverageStart = null;
  let lastCycleAt = null;

  async function load(now) {
    const state = await TrackerState.findById(TRACKER_ID).lean();
    if (state?.lastCycleAt && now - state.lastCycleAt <= MAX_CYCLE_GAP_MS && state.coverageStart) {
      coverageStart = state.coverageStart;
      lastCycleAt = state.lastCycleAt;
    }
    const dates = serviceDatesAround(now).map(compact);
    const rows = await Observation.find({ serviceDate: { $in: dates } }).lean();
    for (const r of rows) obs.set(`${r.tripId}|${r.serviceDate}`, r);
    loaded = true;
    logger.log(`[alerts] rail trip tracker loaded ${rows.length} observation(s); coverage ${coverageStart ? `since ${coverageStart.toISOString()}` : 'starts now'}`);
  }

  /** Drop in-memory observations older than yesterday's service date. */
  function prune(now) {
    const oldest = compact(serviceDatesAround(now)[0]);
    for (const [key, o] of obs) if (o.serviceDate < oldest) obs.delete(key);
  }

  return {
    /**
     * Record one cycle of decoded rail trips.
     * @param {Array<{ tripId, startDate, lineCode, trainId, scheduleRelationship, matchedVersionId? }>} trips
     * @param {Date} now
     */
    async record(trips, now) {
      if (!loaded) await load(now);

      if (!coverageStart || !lastCycleAt || now - lastCycleAt > MAX_CYCLE_GAP_MS) coverageStart = now;
      lastCycleAt = now;

      const fallbackDate = compact(serviceDatesAround(now)[1]);
      const ops = [];
      for (const t of trips) {
        if (!t.tripId) continue;
        const serviceDate = t.startDate || fallbackDate;
        const key = `${t.tripId}|${serviceDate}`;
        const hasVehicle = !!t.trainId;
        const canceled = t.scheduleRelationship === 3;
        const versionId = t.matchedVersionId ? String(t.matchedVersionId) : null;

        const o = obs.get(key) ?? {
          serviceDate, tripId: t.tripId, versionId: null, lineCode: null,
          firstSeenAt: now, lastSeenAt: now, firstVehicleAt: null, canceledAt: null,
        };
        o.lastSeenAt = now;
        o.updatedAt = now;
        if (t.lineCode) o.lineCode = t.lineCode;
        if (versionId) o.versionId = versionId;
        if (hasVehicle && !o.firstVehicleAt) o.firstVehicleAt = now;
        if (canceled && !o.canceledAt) o.canceledAt = now;
        obs.set(key, o);

        const min = { firstSeenAt: now };
        if (hasVehicle) min.firstVehicleAt = now;
        if (canceled) min.canceledAt = now;
        const set = { updatedAt: now };
        if (t.lineCode) set.lineCode = t.lineCode;
        if (versionId) set.versionId = versionId;
        ops.push({
          updateOne: {
            filter: { serviceDate, tripId: t.tripId },
            update: { $min: min, $max: { lastSeenAt: now }, $set: set },
            upsert: true,
            // Leave firstVehicleAt / canceledAt absent until first set: schema defaults would
            // insert null, and $min never replaces null (null sorts below every date).
            setDefaultsOnInsert: false,
          },
        });
      }

      if (ops.length) await Observation.bulkWrite(ops, { ordered: false });
      await TrackerState.updateOne(
        { _id: TRACKER_ID },
        { $set: { coverageStart, lastCycleAt } },
        { upsert: true },
      );
      prune(now);
    },

    /** Ensure state is read back after a restart even on a cycle with no trips to record. */
    async ensureLoaded(now) {
      if (!loaded) await load(now);
    },

    observations() { return obs; },
    get coverageStart() { return coverageStart; },
  };
}

/**
 * The schedule version to judge each service date against: the version most of that date's
 * observed trips matched. During an evening feed swap, yesterday's service date keeps the old
 * version while today's uses the new one, so trips aren't compared against the wrong IDs.
 *
 * @param {Map<string, { serviceDate: string, versionId: string|null }>} observations
 * @returns {Map<string, string>}  YYYYMMDD → versionId
 */
function versionsByServiceDate(observations) {
  const counts = new Map(); // serviceDate → Map(versionId → n)
  for (const o of observations.values()) {
    if (!o.versionId) continue;
    const m = counts.get(o.serviceDate) ?? new Map();
    m.set(o.versionId, (m.get(o.versionId) ?? 0) + 1);
    counts.set(o.serviceDate, m);
  }
  const out = new Map();
  for (const [date, m] of counts) {
    out.set(date, [...m].sort((a, b) => b[1] - a[1])[0][0]);
  }
  return out;
}

/**
 * Classify scheduled trips against what GTFS-RT showed. Pure — no DB, no clock.
 *
 *   missed:   never had a train by scheduled end + missedGraceMin (and not canceled)
 *   late:     no train by scheduled start + lateStartGraceMin (reported, not counted as missed)
 *   eligible: trips whose missed deadline fell inside the window (the denominator)
 *
 * WMATA lists every scheduled trip ~15–40 min before it starts whether or not a train runs it,
 * so "listed in the feed" is not evidence of service — only an assigned train is.
 * Only trips that start ≥ 2 min after coverageStart are judged (we must have watched them).
 * Counts use deadlines inside the last tripWindowMin.
 *
 * @param {{ windows: object[], observations: Map, now: Date, coverageStart: Date|null,
 *           cfg: { lateStartGraceMin: number, missedGraceMin: number, tripWindowMin: number } }} args
 * @returns {Record<string, { missed: object[], late: object[], eligible: number }>}  by lineCode
 */
function classifyTrips({ windows, observations, now, coverageStart, cfg }) {
  const byLine = {};
  if (!coverageStart) return byLine;
  const nowMs = now.getTime();
  const windowStartMs = nowMs - cfg.tripWindowMin * 60000;
  const earliestStartMs = coverageStart.getTime() + COVERAGE_LEAD_MS;

  for (const w of windows) {
    if (!w.lineCode) continue;
    const startMs = w.start.getTime();
    if (startMs < earliestStartMs) continue;
    const o = observations.get(w.key);
    if (o?.canceledAt) continue; // explicit cancellation — reported by rail.canceled_trips
    const line = byLine[w.lineCode] ??= { missed: [], late: [], eligible: 0 };
    const vehicleMs = o?.firstVehicleAt ? new Date(o.firstVehicleAt).getTime() : null;

    const missedDeadline = w.end.getTime() + cfg.missedGraceMin * 60000;
    let missed = false;
    if (missedDeadline <= nowMs && missedDeadline >= windowStartMs) {
      line.eligible++;
      if (vehicleMs == null) { line.missed.push(tripSummary(w, o)); missed = true; }
    }

    const lateDeadline = startMs + cfg.lateStartGraceMin * 60000;
    if (!missed && lateDeadline <= nowMs && lateDeadline >= windowStartMs
        && (vehicleMs == null || vehicleMs > lateDeadline)) {
      line.late.push({ ...tripSummary(w, o), trainAssignedAt: vehicleMs ? new Date(vehicleMs) : null });
    }
  }
  return byLine;
}

/**
 * CANCELED trips first marked within the last tripWindowMin, by line. Works from observations
 * alone, so it doesn't depend on schedule matching.
 *
 * @param {{ observations: Map, now: Date, windowsByKey?: Map, cfg: { tripWindowMin: number } }} args
 * @returns {Record<string, object[]>}
 */
function canceledByLine({ observations, now, windowsByKey = new Map(), cfg }) {
  const since = now.getTime() - cfg.tripWindowMin * 60000;
  const out = {};
  for (const [key, o] of observations) {
    if (!o.canceledAt || !o.lineCode) continue;
    const at = new Date(o.canceledAt).getTime();
    if (at < since || at > now.getTime()) continue;
    const w = windowsByKey.get(key);
    (out[o.lineCode] ??= []).push(w
      ? { ...tripSummary(w, o), canceledAt: new Date(at) }
      : { tripId: o.tripId, serviceDate: o.serviceDate, lineCode: o.lineCode, canceledAt: new Date(at) });
  }
  return out;
}

function tripSummary(w, o) {
  return {
    tripId: w.tripId,
    serviceDate: w.serviceDate,
    lineCode: w.lineCode,
    directionId: w.directionId,
    headsign: w.headsign,
    start: w.start,
    end: w.end,
    listed: !!o,
  };
}

module.exports = {
  createRailTripTracker,
  versionsByServiceDate,
  classifyTrips,
  canceledByLine,
  serviceDatesAround,
  MAX_CYCLE_GAP_MS,
  COVERAGE_LEAD_MS,
};
