const cron = require('node-cron');
const { wmataClient } = require('../middleware/wmata');
const snapshotCache = require('../lib/snapshotCache');
const wmataUsage    = require('../lib/wmataUsage');
const Incident = require('../models/Incident');
const TrainPosition = require('../models/TrainPosition');
const ElevatorOutage = require('../models/ElevatorOutage');
const AdherenceSnapshot = require('../models/AdherenceSnapshot');
const BusPosition = require('../models/BusPosition');
const BusIncident = require('../models/BusIncident');
const RailOccupancy = require('../models/RailOccupancy');
const BusOccupancy = require('../models/BusOccupancy');
const TripUpdate = require('../models/TripUpdate');
const ScheduleAdherenceSnapshot = require('../models/ScheduleAdherenceSnapshot');
const BusScheduleAdherenceSnapshot = require('../models/BusScheduleAdherenceSnapshot');
const GtfsVersion = require('../models/GtfsVersion');
const GtfsStopTime = require('../models/GtfsStopTime');
const GtfsTrip = require('../models/GtfsTrip');
const railGeometry = require('../lib/railGeometry');
const { decodeVehiclePositions } = require('../lib/gtfsRt');
const { decodeTripUpdates, decodeBusTripUpdates } = require('../lib/gtfsRt/tripUpdateDecoder');
const { classifyDelay, classifyScheduleDelay3 } = require('../lib/tripUpdateEnricher');
const { parseGtfsTime, gtfsToUtc } = require('../lib/gtfsStatic/timeUtils');
const { feedHealth } = require('../lib/alerts/feedHealth');
const { runAlertCycle } = require('../lib/alerts');

const GTFS_RAIL_ENABLED = process.env.GTFS_RAIL_OCCUPANCY === 'true';
const GTFS_BUS_ENABLED  = process.env.GTFS_BUS_OCCUPANCY  === 'true';
const GTFS_TRIP_UPDATES_ENABLED = process.env.GTFS_RAIL_TRIP_UPDATES === 'true';
const GTFS_BUS_TRIP_UPDATES_ENABLED = process.env.GTFS_BUS_TRIP_UPDATES === 'true';
// Keep old name for any internal references below
const GTFS_ENABLED = GTFS_RAIL_ENABLED;
const POLLER_ENABLED = process.env.POLLER_ENABLED !== 'false';

// Feature flags as seen by the alert engine (which feeds are fetched, which schedules are loaded)
const ALERT_FLAGS = {
  railVehiclePositions: GTFS_RAIL_ENABLED,
  busVehiclePositions:  GTFS_BUS_ENABLED,
  railTripUpdates:      GTFS_TRIP_UPDATES_ENABLED,
  busTripUpdates:       GTFS_BUS_TRIP_UPDATES_ENABLED,
  railSchedule:         process.env.GTFS_RAIL_SCHEDULE === 'true',
  busSchedule:          process.env.GTFS_BUS_SCHEDULE  === 'true',
  elevators:            true,  // ElevatorIncidents is always fetched
};

// Bus schedule adherence thresholds (WMATA official: 2 min early to 7 min late)
const BUS_SCHEDULE_EARLY_SEC  = parseInt(process.env.BUS_SCHEDULE_EARLY_SEC  ?? '120', 10);
const BUS_SCHEDULE_ONTIME_SEC = parseInt(process.env.BUS_SCHEDULE_ONTIME_SEC ?? '420', 10);
const BUS_SCHEDULE_MINOR_SEC  = parseInt(process.env.BUS_SCHEDULE_MINOR_SEC  ?? '900', 10);

// Bus fetch cadence: alternate skip/fetch so the 0.7 MB feed is fetched every ~60s, not 30s
let busSkipNext = false;

// Bus detail cycles: populate buses array only every 5 fetches (~5 min at 60s cadence)
let busCycleCount = 0;

// Bus stop-time cache: keyed by `${versionId}:${tripId}` → GtfsStopTime[]
// Cleared whenever the active/previous version set changes.
let busStopTimeCache = new Map();
let busVersionCacheKey = '';

// Startup log
[
  'GTFS_RAIL_OCCUPANCY', 'GTFS_BUS_OCCUPANCY', 'GTFS_RAIL_SCHEDULE', 'GTFS_RAIL_TRIP_UPDATES',
  'GTFS_BUS_SCHEDULE', 'GTFS_BUS_TRIP_UPDATES',
  'SCHEDULE_EARLY_SEC', 'SCHEDULE_ONTIME_SEC', 'SCHEDULE_MINOR_SEC',
  'BUS_SCHEDULE_EARLY_SEC', 'BUS_SCHEDULE_ONTIME_SEC', 'BUS_SCHEDULE_MINOR_SEC',
].forEach(k => console.log(`[poller] ${k}=${process.env[k] ?? '(unset)'}`));
console.log(`[poller] POLLER_ENABLED=${POLLER_ENABLED}`);
if (GTFS_TRIP_UPDATES_ENABLED) {
  console.log(`[poller]   VP join: ${GTFS_RAIL_ENABLED ? 'ENABLED (rail VP feed)' : 'DISABLED (fallback to TU vehicle.id)'}`);
}

// State-change tracking for occupancy availability (null=unknown, true=available, false=unavailable)
let railOccupancyAvailable = null;
let busOccupancyAvailable  = null;

// Latest rail results for the alert engine. Kept across cycles so one failed fetch doesn't
// read as "everything cleared"; the alert health checks decide whether they're fresh enough.
const lastRail = {
  scheduleAdherence: null,  // { snapshotAt, coverageRate, degraded, lineSummaries }
  headway: null,            // computeAdherence() result incl. tracks
  elevators: null,          // ElevatorIncidents array
  versionIds: [],           // rail GtfsVersion ids (active + previous) as strings
};

/**
 * Latest schedule-match result per mode for system.schedule_match_degraded:
 * { snapshotAt, rate (0–1, or null when matching couldn't run), matchableTrips, reason? }.
 * Only replaced when the trip-update feed was decoded, so a stale value means matching stopped.
 */
const lastScheduleMatch = { rail: null, bus: null };

/**
 * Compute a schedule adherence snapshot from enriched trip objects
 * (after VP join and delay computation).  Pure function — no DB.
 *
 * Trips are bucketed by scheduleRelationship first:
 *   SR=3 (CANCELED)     → canceled counter
 *   SR=2 (UNSCHEDULED)  → unscheduled counter
 *   SR=1 (ADDED)        → added counter
 *   SR=0/null (SCHEDULED) → 3-bucket delay classification
 *
 * summary.total counts SCHEDULED trips only.
 *
 * rawTrips must NOT include inactive SCHEDULED trips (no future stop-time updates — not yet
 * departed or already complete); pass their per-line counts via options.inactiveByLine.
 * Inactive trips are reported as a count and excluded from total / noPrediction / on-time %.
 *
 * @param {object[]} rawTrips    - decoded trips with trainId/vehicleId/delaySeconds/delayLabel/scheduleRelationship
 * @param {boolean}  degraded
 * @param {number}   coverageRate  - fraction [0,1] of trips matched to static schedule
 * @param {object}   [options]
 * @param {Record<string, number>} [options.inactiveByLine={}]  lineCode → inactive SCHEDULED trips
 * @returns {object}  Payload for ScheduleAdherenceSnapshot.create (minus snapshotAt/feedTimestamp)
 */
function computeScheduleAdherence(rawTrips, degraded, coverageRate, { inactiveByLine = {} } = {}) {
  const summary = {
    total: 0, early: 0, onTime: 0, minor: 0, significant: 0,
    noPrediction: 0, canceled: 0, unscheduled: 0, added: 0, inactive: 0,
  };
  const byLine  = {};
  const trainRecords = [];

  function ensureLine(lineCode) {
    if (!byLine[lineCode]) {
      byLine[lineCode] = {
        lineCode,
        total: 0, early: 0, onTime: 0, minor: 0, significant: 0,
        noPrediction: 0, canceled: 0, unscheduled: 0, added: 0, inactive: 0,
      };
    }
    return byLine[lineCode];
  }

  for (const [lineCode, n] of Object.entries(inactiveByLine)) {
    summary.inactive += n;
    if (lineCode !== 'null') ensureLine(lineCode).inactive += n;
  }

  for (const trip of rawTrips) {
    const sr = trip.scheduleRelationship ?? 0;
    const lineCode = trip.lineCode;

    if (sr === 3) {
      summary.canceled++;
      if (lineCode) ensureLine(lineCode).canceled++;
    } else if (sr === 2) {
      summary.unscheduled++;
      if (lineCode) ensureLine(lineCode).unscheduled++;
    } else if (sr === 1) {
      summary.added++;
      if (lineCode) ensureLine(lineCode).added++;
    } else {
      // SCHEDULED (sr=0 or null)
      summary.total++;
      if (lineCode) ensureLine(lineCode).total++;

      if (trip.delaySeconds != null) {
        const bucket = classifyScheduleDelay3(trip.delaySeconds);
        summary[bucket]++;
        if (lineCode) ensureLine(lineCode)[bucket]++;
      } else {
        summary.noPrediction++;
        if (lineCode) ensureLine(lineCode).noPrediction++;
      }

      if (trip.trainId) {
        trainRecords.push({
          trainId:         trip.trainId,
          trainNumber:     null,
          lineCode:        trip.lineCode,
          directionNum:    null,
          circuitId:       null,
          tripId:          trip.tripId ?? null,
          delaySeconds:    trip.delaySeconds ?? null,
          delayLabel:      trip.delayLabel ?? null,
          destinationCode: null,
        });
      }
    }
  }

  const withDelay = trainRecords.filter(t => t.delaySeconds !== null).length;
  console.log(`[poller] Schedule adherence: ${summary.total} scheduled (${summary.inactive} inactive), ${withDelay} with delay, canceled=${summary.canceled}, degraded=${degraded}`);

  return {
    summary,
    lineSummaries: Object.values(byLine),
    trains:        trainRecords,
    coverageRate,
    degraded,
  };
}

/**
 * Split decoded rail trips into active trips and inactive SCHEDULED trips (no future
 * stop-time update: not yet departed or already complete). Non-SCHEDULED trips are always
 * active here — the decoder never gives them a reference stop. Mirrors the bus partition.
 *
 * @param {object[]} rawTrips
 * @returns {{ activeTrips: object[], inactiveByLine: Record<string, number> }}
 */
function partitionInactiveRailTrips(rawTrips) {
  const inactiveByLine = {};
  const activeTrips = [];
  for (const t of rawTrips) {
    const sr = t.scheduleRelationship ?? 0;
    if (sr === 0 && t.refStopSequence == null) {
      inactiveByLine[t.lineCode] = (inactiveByLine[t.lineCode] || 0) + 1;
    } else {
      activeTrips.push(t);
    }
  }
  return { activeTrips, inactiveByLine };
}

function computeAdherence(trainPositions, standardRoutes) {
  const { circuitMap, routeLen } = railGeometry.buildRouteMaps(standardRoutes);

  // Keep only Normal-service trains with a resolvable circuit sequence
  const withSeq = trainPositions
    .filter(t => t.LineCode && t.DirectionNum && t.CircuitId && t.ServiceType === 'Normal')
    .map(t => {
      const seq = circuitMap[t.LineCode]?.[t.DirectionNum]?.get(t.CircuitId);
      return seq !== undefined ? { ...t, currentSeq: seq } : null;
    })
    .filter(Boolean);

  // Group by line + direction (track)
  const groups = {};
  for (const t of withSeq) {
    const key = `${t.LineCode}_${t.DirectionNum}`;
    (groups[key] = groups[key] || []).push(t);
  }

  const trains = [];
  const tracks = [];
  for (const [key, group] of Object.entries(groups)) {
    const [lineCode, dirStr] = key.split('_');
    const trackNum = parseInt(dirStr, 10);
    const len = routeLen[lineCode]?.[trackNum] || 100;

    group.sort((a, b) => a.currentSeq - b.currentSeq);
    const spacing = len / (group.length + 1);
    tracks.push({ lineCode, directionNum: trackNum, routeLen: len, spacing, count: group.length });
    const minorThreshold = spacing * 0.10;
    const significantThreshold = spacing * 0.25;

    group.forEach((t, i) => {
      const expectedSeq = Math.round(spacing * (i + 1));
      const deviation = t.currentSeq - expectedSeq;
      const abs = Math.abs(deviation);
      const status = abs <= minorThreshold ? 'on-time' : abs <= significantThreshold ? 'minor' : 'significant';

      trains.push({
        trainId: t.TrainId,
        trainNumber: t.TrainNumber,
        lineCode: t.LineCode,
        directionNum: t.DirectionNum,
        circuitId: t.CircuitId,
        currentSeq: t.currentSeq,
        expectedSeq,
        deviation,
        status,
        carCount: t.CarCount,
        destinationCode: t.DestinationStationCode ?? t.DestinationCode ?? null,
      });
    });
  }

  // Roll up global + per-line summaries
  const summary = { total: 0, onTime: 0, minor: 0, significant: 0 };
  const byLine = {};

  for (const t of trains) {
    summary.total++;
    if (t.status === 'on-time') summary.onTime++;
    else if (t.status === 'minor') summary.minor++;
    else summary.significant++;

    if (!byLine[t.lineCode]) byLine[t.lineCode] = { lineCode: t.lineCode, total: 0, onTime: 0, minor: 0, significant: 0 };
    byLine[t.lineCode].total++;
    if (t.status === 'on-time') byLine[t.lineCode].onTime++;
    else if (t.status === 'minor') byLine[t.lineCode].minor++;
    else byLine[t.lineCode].significant++;
  }

  // tracks: per line+direction ideal spacing (used by rail.bunching_gap; not persisted)
  return { trains, summary, lineSummaries: Object.values(byLine), tracks };
}

/**
 * Batch-query scheduled stop times for matchable trips across active and previous versions.
 * Previous rows are inserted first; active rows override on the same key (active wins).
 *
 * @param {object[]} matchableTrips  - trips with { tripId, refStopSequence }
 * @param {object[]} versions        - [{_id, status, feedDate}] (active + previous)
 * @returns {Promise<{ schedMap: Map, matchedActive: number, matchedPrevious: number }>}
 */
async function lookupScheduledTimes(matchableTrips, versions) {
  if (!matchableTrips.length || !versions.length) {
    return { schedMap: new Map(), matchedActive: 0, matchedPrevious: 0 };
  }

  const versionIds = versions.map(v => v._id);
  const refPairs   = matchableTrips.map(t => ({ tripId: t.tripId, stopSequence: t.refStopSequence }));

  const staticRows = await GtfsStopTime.find({
    version: { $in: versionIds },
    $or: refPairs,
  }).lean();

  // Build a versionId → status lookup for O(1) access
  const versionStatus = {};
  for (const v of versions) versionStatus[v._id.toString()] = v.status;

  const schedMap = new Map();

  // First pass: previous rows fill the map
  for (const r of staticRows) {
    if (versionStatus[r.version.toString()] === 'previous') {
      schedMap.set(`${r.tripId}:${r.stopSequence}`, { row: r, source: 'previous' });
    }
  }
  // Second pass: active rows override (active wins on conflict)
  for (const r of staticRows) {
    if (versionStatus[r.version.toString()] === 'active') {
      schedMap.set(`${r.tripId}:${r.stopSequence}`, { row: r, source: 'active' });
    }
  }

  let matchedActive = 0;
  let matchedPrevious = 0;
  for (const trip of matchableTrips) {
    const entry = schedMap.get(`${trip.tripId}:${trip.refStopSequence}`);
    if (entry?.source === 'active')   matchedActive++;
    else if (entry?.source === 'previous') matchedPrevious++;
  }

  return { schedMap, matchedActive, matchedPrevious };
}

/**
 * Classify a bus schedule delay in seconds using WMATA's official definition:
 * early = more than BUS_SCHEDULE_EARLY_SEC seconds early (negative)
 * onTime = between -BUS_SCHEDULE_EARLY_SEC and +BUS_SCHEDULE_ONTIME_SEC
 * minor = BUS_SCHEDULE_ONTIME_SEC to BUS_SCHEDULE_MINOR_SEC late
 * significant = > BUS_SCHEDULE_MINOR_SEC late
 */
function classifyBusDelay(delaySec) {
  if (delaySec <= -BUS_SCHEDULE_EARLY_SEC)  return 'early';
  if (delaySec <= BUS_SCHEDULE_ONTIME_SEC)  return 'onTime';
  if (delaySec <= BUS_SCHEDULE_MINOR_SEC)   return 'minor';
  return 'significant';
}

/**
 * Batch-query scheduled stop times for matchable bus trips across active and previous versions.
 * For each trip, iterates refCandidates in order and picks the first candidate that
 * matches a GtfsStopTime row. Mutates trip to set refStopSequence and refActualTimeSec.
 *
 * @param {object[]} matchableTrips  - bus trips with { tripId, refCandidates: [{stopSequence, actualTimeSec}] }
 * @param {object[]} versions        - [{_id, status, feedDate}] (active + previous)
 * @returns {Promise<{ schedMap: Map, matchedActive: number, matchedPrevious: number }>}
 */
async function lookupBusScheduledTimes(matchableTrips, versions) {
  if (!matchableTrips.length || !versions.length) {
    return { schedMap: new Map(), matchedActive: 0, matchedPrevious: 0 };
  }

  const versionIds = versions.map(v => v._id);

  // Build $or from all candidate {tripId, stopSequence} pairs across all trips
  const allPairs = [];
  for (const trip of matchableTrips) {
    for (const cand of trip.refCandidates) {
      allPairs.push({ tripId: trip.tripId, stopSequence: cand.stopSequence });
    }
  }

  if (!allPairs.length) {
    return { schedMap: new Map(), matchedActive: 0, matchedPrevious: 0 };
  }

  const staticRows = await GtfsStopTime.find({
    version: { $in: versionIds },
    $or: allPairs,
  }).lean();

  // Build a versionId → status lookup for O(1) access
  const versionStatus = {};
  for (const v of versions) versionStatus[v._id.toString()] = v.status;

  const schedMap = new Map();
  // Previous rows first; active overrides
  for (const r of staticRows) {
    if (versionStatus[r.version.toString()] === 'previous') {
      schedMap.set(`${r.tripId}:${r.stopSequence}`, { row: r, source: 'previous' });
    }
  }
  for (const r of staticRows) {
    if (versionStatus[r.version.toString()] === 'active') {
      schedMap.set(`${r.tripId}:${r.stopSequence}`, { row: r, source: 'active' });
    }
  }

  // For each trip, iterate refCandidates in order; first candidate that matches wins
  let matchedActive = 0;
  let matchedPrevious = 0;

  for (const trip of matchableTrips) {
    for (const cand of trip.refCandidates) {
      const entry = schedMap.get(`${trip.tripId}:${cand.stopSequence}`);
      if (entry) {
        // Mutate trip with the winning candidate
        trip.refStopSequence  = cand.stopSequence;
        trip.refActualTimeSec = cand.actualTimeSec;
        if (entry.source === 'active')   matchedActive++;
        else                             matchedPrevious++;
        break;
      }
    }
  }

  return { schedMap, matchedActive, matchedPrevious };
}

/**
 * Select the current (most recently started) trip per vehicle from a set of
 * active SCHEDULED trips.  "Current" = started ≤ nowSec.  Among started trips
 * for the same vehicle, the one with the latest startTime wins.
 * Trips without a vehicleId, startTime, or parseable startDate are skipped.
 *
 * @param {object[]} trips   - active bus trips with vehicleId/startDate/startTime
 * @param {number}   nowSec  - current time in seconds (feedTimestampSec)
 * @returns {Set<string>}    tripId values for the current trip per vehicle
 */
function selectCurrentTrips(trips, nowSec) {
  const byVehicle = new Map(); // vehicleId → { tripId, startEpoch }

  for (const trip of trips) {
    if (!trip.vehicleId || !trip.startTime || !trip.startDate) continue;

    const dateStr = `${trip.startDate.slice(0, 4)}-${trip.startDate.slice(4, 6)}-${trip.startDate.slice(6, 8)}`;
    let startEpoch;
    try {
      startEpoch = Math.floor(gtfsToUtc(dateStr, parseGtfsTime(trip.startTime)).getTime() / 1000);
    } catch {
      continue;
    }

    if (startEpoch > nowSec) continue; // upcoming trip — skip

    const existing = byVehicle.get(trip.vehicleId);
    if (!existing || startEpoch > existing.startEpoch) {
      byVehicle.set(trip.vehicleId, { tripId: trip.tripId, startEpoch });
    }
  }

  return new Set([...byVehicle.values()].map(v => v.tripId).filter(Boolean));
}

/**
 * Cache-based variant of lookupBusScheduledTimes.
 * Fetches GtfsStopTime rows for uncached tripIds in one batched query (by tripId,
 * not by {tripId, stopSequence} pairs), then resolves candidates from the cache.
 * Cache is cleared when the active/previous version set changes.
 *
 * @param {object[]} matchableTrips  - bus trips with { tripId, refCandidates }
 * @param {object[]} versions        - [{_id, status, feedDate}]
 * @returns {Promise<{ schedMap: Map, matchedActive: number, matchedPrevious: number }>}
 */
async function lookupBusScheduledTimesV2(matchableTrips, versions) {
  if (!matchableTrips.length || !versions.length) {
    return { schedMap: new Map(), matchedActive: 0, matchedPrevious: 0 };
  }

  // Invalidate cache when version set changes
  const newKey = versions.map(v => `${v._id}:${v.status}`).sort().join('|');
  if (newKey !== busVersionCacheKey) {
    busStopTimeCache.clear();
    busVersionCacheKey = newKey;
  }

  const versionIds = versions.map(v => v._id);

  // Find tripIds not yet cached for any version
  const uncachedTripIds = [...new Set(
    matchableTrips.map(t => t.tripId).filter(id =>
      id != null && !versions.some(v => busStopTimeCache.has(`${v._id}:${id}`))
    ),
  )];

  if (uncachedTripIds.length) {
    const t0 = Date.now();
    const rows = await GtfsStopTime.find({
      version: { $in: versionIds },
      tripId:  { $in: uncachedTripIds },
    }).lean();
    console.log(`[poller] Bus GtfsStopTime query: ${Date.now() - t0}ms, ${rows.length} rows, ${uncachedTripIds.length} trips`);

    for (const r of rows) {
      const key = `${r.version}:${r.tripId}`;
      if (!busStopTimeCache.has(key)) busStopTimeCache.set(key, []);
      busStopTimeCache.get(key).push(r);
    }
    // Ensure cache entries exist for miss trips too (avoid re-querying)
    for (const v of versions) {
      for (const id of uncachedTripIds) {
        if (!busStopTimeCache.has(`${v._id}:${id}`)) {
          busStopTimeCache.set(`${v._id}:${id}`, []);
        }
      }
    }
  }

  // Build schedMap from cache: previous fills first, active overrides
  const schedMap = new Map();

  for (const v of versions) {
    if (v.status !== 'previous') continue;
    for (const trip of matchableTrips) {
      if (!trip.tripId) continue;
      const rows = busStopTimeCache.get(`${v._id}:${trip.tripId}`) ?? [];
      for (const r of rows) {
        schedMap.set(`${r.tripId}:${r.stopSequence}`, { row: r, source: 'previous' });
      }
    }
  }
  for (const v of versions) {
    if (v.status !== 'active') continue;
    for (const trip of matchableTrips) {
      if (!trip.tripId) continue;
      const rows = busStopTimeCache.get(`${v._id}:${trip.tripId}`) ?? [];
      for (const r of rows) {
        schedMap.set(`${r.tripId}:${r.stopSequence}`, { row: r, source: 'active' });
      }
    }
  }

  // For each trip, iterate refCandidates in order; first cache-hit wins
  let matchedActive = 0;
  let matchedPrevious = 0;

  for (const trip of matchableTrips) {
    for (const cand of trip.refCandidates) {
      const entry = schedMap.get(`${trip.tripId}:${cand.stopSequence}`);
      if (entry) {
        trip.refStopSequence  = cand.stopSequence;
        trip.refActualTimeSec = cand.actualTimeSec;
        if (entry.source === 'active')   matchedActive++;
        else                             matchedPrevious++;
        break;
      }
    }
  }

  return { schedMap, matchedActive, matchedPrevious };
}

/**
 * Compute a bus schedule adherence snapshot from enriched bus trip objects.
 * Groups by routeId → routeSummaries. Uses bus-specific delay thresholds.
 *
 * rawTrips must NOT include inactive SCHEDULED trips (those with no future STUs);
 * pass their count via options.inactiveCount instead.
 *
 * @param {object[]} rawTrips    - active + non-SCHEDULED bus trips with delaySeconds/delayLabel/delayMethod/scheduleRelationship
 * @param {boolean}  degraded
 * @param {number}   coverageRate
 * @param {object}   [options]
 * @param {number}   [options.inactiveCount=0]      - SCHEDULED trips with no future STUs (not in total)
 * @param {Set|null} [options.currentTripIds=null]  - if set, only trips in this Set produce bus records
 * @returns {object}  Payload for BusScheduleAdherenceSnapshot.create (minus snapshotAt/feedTimestamp)
 */
function computeBusScheduleAdherence(rawTrips, degraded, coverageRate, {
  inactiveCount = 0,
  currentTripIds = null,
} = {}) {
  const summary = {
    total: 0, early: 0, onTime: 0, minor: 0, significant: 0,
    noPrediction: 0, canceled: 0, unscheduled: 0, added: 0,
    inactive: inactiveCount,
  };
  const methodCounts = { timepoint: 0, tripDelay: 0 };
  const byRoute = {};
  const busRecords = [];

  function ensureRoute(routeId) {
    if (!byRoute[routeId]) {
      byRoute[routeId] = {
        routeId,
        total: 0, early: 0, onTime: 0, minor: 0, significant: 0,
        noPrediction: 0, canceled: 0, unscheduled: 0, added: 0,
      };
    }
    return byRoute[routeId];
  }

  for (const trip of rawTrips) {
    const sr = trip.scheduleRelationship ?? 0;
    const routeId = trip.routeId;

    if (sr === 3) {
      summary.canceled++;
      if (routeId) ensureRoute(routeId).canceled++;
    } else if (sr === 2) {
      summary.unscheduled++;
      if (routeId) ensureRoute(routeId).unscheduled++;
    } else if (sr === 1) {
      summary.added++;
      if (routeId) ensureRoute(routeId).added++;
    } else {
      // SCHEDULED (active only — inactive excluded before call)
      summary.total++;
      if (routeId) ensureRoute(routeId).total++;

      if (trip.delaySeconds != null) {
        const bucket = classifyBusDelay(trip.delaySeconds);
        summary[bucket]++;
        if (routeId) ensureRoute(routeId)[bucket]++;
        // Track which method produced the delay
        if (trip.delayMethod === 'tripDelay') methodCounts.tripDelay++;
        else                                  methodCounts.timepoint++;
      } else {
        summary.noPrediction++;
        if (routeId) ensureRoute(routeId).noPrediction++;
      }

      // Only current trips (latest per vehicle) go into the bus records array
      const isCurrent = currentTripIds == null || currentTripIds.has(trip.tripId);
      if (trip.vehicleId && isCurrent) {
        busRecords.push({
          vehicleId:    trip.vehicleId,
          routeId:      trip.routeId ?? null,
          tripId:       trip.tripId ?? null,
          delaySeconds: trip.delaySeconds ?? null,
          delayLabel:   trip.delayLabel ?? null,
        });
      }
    }
  }

  const withDelay = busRecords.filter(b => b.delaySeconds !== null).length;
  console.log(`[poller] Bus schedule adherence: ${summary.total} scheduled (${inactiveCount} inactive), ${withDelay} with delay, canceled=${summary.canceled}, degraded=${degraded}`);

  return {
    summary,
    routeSummaries: Object.values(byRoute),
    buses: busRecords,
    coverageRate,
    degraded,
    methodCounts,
  };
}

async function fetchAndStore() {
  const snapshotAt = new Date();

  // Will be populated by VP block if GTFS_RAIL_ENABLED; used by TU block
  let tripToTrainMap = new Map();
  // Decoded rail TU trips from this cycle (null if the fetch/decode failed); for the alert engine
  let railTripsThisCycle = null;

  try {
    const feeds = [
      wmataClient.get('/Incidents.svc/json/Incidents'),
      wmataClient.get('/TrainPositions/TrainPositions?contentType=json'),
      wmataClient.get('/Incidents.svc/json/ElevatorIncidents'),
      wmataClient.get('/Bus.svc/json/jBusPositions'),
      wmataClient.get('/Incidents.svc/json/BusIncidents'),
    ];
    if (GTFS_RAIL_ENABLED) feeds.push(wmataClient.get('/gtfs/rail-gtfsrt-vehiclepositions.pb', { responseType: 'arraybuffer' }));
    if (GTFS_BUS_ENABLED)  feeds.push(wmataClient.get('/gtfs/bus-gtfsrt-vehiclepositions.pb',  { responseType: 'arraybuffer' }));
    if (GTFS_TRIP_UPDATES_ENABLED) feeds.push(wmataClient.get('/gtfs/rail-gtfsrt-tripupdates.pb', { responseType: 'arraybuffer' }));
    // Bus TU feed: alternate skip/fetch so the 0.7 MB feed is fetched every ~60s, not 30s
    const fetchBusTu = GTFS_BUS_TRIP_UPDATES_ENABLED && !busSkipNext;
    busSkipNext = !busSkipNext;
    if (fetchBusTu) feeds.push(wmataClient.get('/gtfs/bus-gtfsrt-tripupdates.pb', { responseType: 'arraybuffer' }));

    const results = await Promise.allSettled(feeds);
    const [incRes, trainRes, elevRes, busPositionsRes, busIncidentsRes] = results;
    let idx = 5;
    const gtfsRailRes        = GTFS_RAIL_ENABLED          ? results[idx++] : undefined;
    const gtfsBusRes         = GTFS_BUS_ENABLED           ? results[idx++] : undefined;
    const gtfsTripUpdatesRes    = GTFS_TRIP_UPDATES_ENABLED ? results[idx++] : undefined;
    const gtfsBusTripUpdatesRes = fetchBusTu                ? results[idx++] : undefined;
    // Legacy alias for the rail block below
    const gtfsRes = gtfsRailRes;

    if (incRes.status === 'fulfilled') {
      const rawIncidents = incRes.value.data.Incidents || [];
      snapshotCache.set('incidents', rawIncidents);
      const incidents = rawIncidents.map(i => ({ ...i, snapshotAt }));
      if (incidents.length) await Incident.insertMany(incidents);
    } else {
      console.error('Incidents fetch error:', incRes.reason?.message);
    }

    let trainPositions = [];
    if (trainRes.status === 'fulfilled') {
      trainPositions = trainRes.value.data.TrainPositions || [];
      snapshotCache.set('trainPositions', trainPositions);
      feedHealth.record('trainPositions', { fetchedAt: snapshotAt });
      const trains = trainPositions.map(t => ({ ...t, snapshotAt }));
      if (trains.length) await TrainPosition.insertMany(trains);
    } else {
      console.error('Train positions fetch error:', trainRes.reason?.message);
    }

    if (elevRes.status === 'fulfilled') {
      const rawOutages = elevRes.value.data.ElevatorIncidents || [];
      snapshotCache.set('elevators', rawOutages);
      lastRail.elevators = rawOutages;
      feedHealth.record('elevatorIncidents', { fetchedAt: snapshotAt });
      const outages = rawOutages.map(e => ({ ...e, snapshotAt }));
      if (outages.length) await ElevatorOutage.insertMany(outages);
    } else {
      console.error('Elevator outages fetch error:', elevRes.reason?.message);
    }

    if (busPositionsRes.status === 'fulfilled') {
      const rawBusPositions = busPositionsRes.value.data.BusPositions || [];
      snapshotCache.set('busPositions', rawBusPositions);
      const busPositions = rawBusPositions.map(p => ({ ...p, snapshotAt }));
      if (busPositions.length) await BusPosition.insertMany(busPositions);
    } else {
      console.error('Bus positions fetch error:', busPositionsRes.reason?.message);
    }

    if (busIncidentsRes.status === 'fulfilled') {
      const rawBusIncidents = busIncidentsRes.value.data.BusIncidents || [];
      snapshotCache.set('busIncidents', rawBusIncidents);
      const busIncidents = rawBusIncidents.map(i => ({ ...i, snapshotAt }));
      if (busIncidents.length) await BusIncident.insertMany(busIncidents);
      console.log(`[poller] Bus incidents from WMATA: ${busIncidents.length}`);
    } else {
      console.error('Bus incidents fetch error:', busIncidentsRes.reason?.message);
    }

    if (GTFS_RAIL_ENABLED && gtfsRes?.status === 'fulfilled') {
      try {
        const { feedTimestamp, vehicles, tripMap } = decodeVehiclePositions(gtfsRes.value.data);
        feedHealth.record('railVehiclePositions', { fetchedAt: snapshotAt, feedTimestamp });

        // Build tripId → TrainId bridge from the VP feed (100% TrainId coverage)
        for (const [vehicleId, tripId] of tripMap.entries()) {
          tripToTrainMap.set(tripId, vehicleId);
        }

        const hasUsefulData = vehicles.some(v => v.occupancyStatus != null
          && v.occupancyStatus !== 0 && v.occupancyStatus !== 7);
        if (hasUsefulData) {
          if (railOccupancyAvailable !== true) {
            console.log(`[poller] GTFS-RT rail occupancy now AVAILABLE (${vehicles.length} vehicles)`);
            railOccupancyAvailable = true;
          }
          await RailOccupancy.create({ snapshotAt, feedTimestamp, vehicles });
        } else {
          if (railOccupancyAvailable !== false) {
            const hist = vehicles.reduce((a, v) => { a[v.occupancyStatus ?? 'null'] = (a[v.occupancyStatus ?? 'null'] || 0) + 1; return a; }, {});
            console.log(`[poller] GTFS-RT rail occupancy UNAVAILABLE — histogram: ${JSON.stringify(hist)} (${vehicles.length} vehicles)`);
            railOccupancyAvailable = false;
          }
        }
      } catch (err) {
        console.error('GTFS-RT rail decode/save error:', err.message);
      }
    } else if (GTFS_RAIL_ENABLED && gtfsRes) {
      console.error('GTFS-RT rail fetch error:', gtfsRes.reason?.message);
    }

    if (GTFS_BUS_ENABLED && gtfsBusRes?.status === 'fulfilled') {
      try {
        const { feedTimestamp, vehicles } = decodeVehiclePositions(gtfsBusRes.value.data);
        feedHealth.record('busVehiclePositions', { fetchedAt: snapshotAt, feedTimestamp });
        const hasUsefulData = vehicles.some(v => v.occupancyStatus != null
          && v.occupancyStatus !== 0 && v.occupancyStatus !== 7);
        if (hasUsefulData) {
          if (busOccupancyAvailable !== true) {
            console.log(`[poller] GTFS-RT bus occupancy now AVAILABLE (${vehicles.length} vehicles)`);
            busOccupancyAvailable = true;
          }
          await BusOccupancy.create({ snapshotAt, feedTimestamp, vehicles });
        } else {
          if (busOccupancyAvailable !== false) {
            const hist = vehicles.reduce((a, v) => { a[v.occupancyStatus ?? 'null'] = (a[v.occupancyStatus ?? 'null'] || 0) + 1; return a; }, {});
            console.log(`[poller] GTFS-RT bus occupancy UNAVAILABLE — histogram: ${JSON.stringify(hist)} (${vehicles.length} vehicles)`);
            busOccupancyAvailable = false;
          }
        }
      } catch (err) {
        console.error('GTFS-RT bus decode/save error:', err.message);
      }
    } else if (GTFS_BUS_ENABLED && gtfsBusRes) {
      console.error('GTFS-RT bus fetch error:', gtfsBusRes.reason?.message);
    }

    if (GTFS_TRIP_UPDATES_ENABLED && gtfsTripUpdatesRes?.status === 'fulfilled') {
      try {
        const { feedTimestamp: tuFeedTs, feedTimestampSec, trips: rawTrips } =
          decodeTripUpdates(gtfsTripUpdatesRes.value.data);
        feedHealth.record('railTripUpdates', { fetchedAt: snapshotAt, feedTimestamp: tuFeedTs });

        // VP join: fill trainId from tripToTrainMap (built from rail VP feed)
        // For unjoined trips, fall back to vehicleId if it looks like a TrainId (digits only)
        for (const trip of rawTrips) {
          trip.trainId = tripToTrainMap.get(trip.tripId)
            ?? (/^\d+$/.test(trip.vehicleId ?? '') ? trip.vehicleId : null);
        }
        railTripsThisCycle = rawTrips;

        // Static schedule lookup — compute delaySeconds per trip (active + previous versions)
        const versions = await GtfsVersion.find(
          { mode: 'rail', status: { $in: ['active', 'previous'] } },
          { _id: 1, status: 1, feedDate: 1 },
        ).lean();
        lastRail.versionIds = versions.map(v => String(v._id));
        const matchableTrips = rawTrips.filter(t => t.refStopSequence != null);

        if (versions.length && matchableTrips.length) {
          const { schedMap, matchedActive, matchedPrevious } =
            await lookupScheduledTimes(matchableTrips, versions);

          const matchCount = matchableTrips.filter(t =>
            schedMap.has(`${t.tripId}:${t.refStopSequence}`)
          ).length;
          const matchRate = matchableTrips.length > 0 ? matchCount / matchableTrips.length : 0;
          const degraded  = matchRate < 0.80;
          lastScheduleMatch.rail = { snapshotAt, rate: matchRate, matchableTrips: matchableTrips.length };
          if (degraded) {
            const unmatched = matchableTrips
              .filter(t => !schedMap.has(`${t.tripId}:${t.refStopSequence}`))
              .slice(0, 5)
              .map(t => t.tripId);
            const feedDates = versions.map(v => `${v.status}:${v.feedDate}`).join(', ');
            console.warn(`[poller] TripUpdate degraded: match rate ${(matchRate * 100).toFixed(1)}% (${feedDates}); unmatched sample: ${unmatched.join(', ')}`);
          }

          // Update lastMatchAt on the previous version if it contributed to any match
          if (matchedPrevious > 0) {
            const prevVer = versions.find(v => v.status === 'previous');
            if (prevVer) {
              await GtfsVersion.updateOne({ _id: prevVer._id }, { $set: { lastMatchAt: new Date() } });
            }
          }

          // Compute delay = actual arrival time − scheduled arrival time
          for (const trip of rawTrips) {
            if (trip.refStopSequence == null) continue;
            const entry = schedMap.get(`${trip.tripId}:${trip.refStopSequence}`);
            if (!entry) continue;
            const row = entry.row;
            // Which schedule version this trip matched — alert rules judge each service date
            // against the version its RT trips actually use (handles the feed swap).
            trip.matchedVersionId = String(row.version);

            // Convert YYYYMMDD startDate to "YYYY-MM-DD" for gtfsToUtc
            const dateStr = trip.startDate
              ? `${trip.startDate.slice(0, 4)}-${trip.startDate.slice(4, 6)}-${trip.startDate.slice(6, 8)}`
              : new Date(tuFeedTs).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

            // GtfsStopTime stores seconds-since-midnight (arrivalSec / departureSec)
            const scheduledSec = row.arrivalSec ?? row.departureSec;
            const scheduledTimeSec = Math.floor(
              gtfsToUtc(dateStr, scheduledSec).getTime() / 1000
            );
            trip.delaySeconds   = trip.refActualTimeSec - scheduledTimeSec;
            trip.delayLabel     = classifyDelay(trip.delaySeconds);
            trip.refActualTime  = new Date(trip.refActualTimeSec * 1000);
          }

          // Save slim TripUpdate doc
          if (rawTrips.length) {
            await TripUpdate.create({ snapshotAt, feedTimestamp: tuFeedTs, trips: rawTrips });
          }

          // Compute and persist schedule adherence snapshot
          try {
            const { activeTrips, inactiveByLine } = partitionInactiveRailTrips(rawTrips);
            const sas = computeScheduleAdherence(activeTrips, degraded, matchRate, { inactiveByLine });
            await ScheduleAdherenceSnapshot.create({
              snapshotAt, feedTimestamp: tuFeedTs, ...sas, matchedActive, matchedPrevious,
            });
            lastRail.scheduleAdherence = {
              snapshotAt, coverageRate: sas.coverageRate, degraded, lineSummaries: sas.lineSummaries,
            };
          } catch (err) {
            console.error('[poller] ScheduleAdherence computation error:', err.message);
          }
        } else {
          // No GTFS static version available — save trips with null delays, skip adherence snapshot
          if (!versions.length) {
            console.warn('[poller] No active GTFS static version — skipping delay computation');
            lastScheduleMatch.rail = {
              snapshotAt, rate: null, matchableTrips: matchableTrips.length, reason: 'no active rail schedule version',
            };
          } else {
            // Nothing to match (e.g. overnight, no trains): matching is fine, just idle. Recording
            // it keeps system.schedule_match_degraded from reading silence as "matching stopped";
            // the rule's min-trips guard ignores the vacuous rate.
            lastScheduleMatch.rail = { snapshotAt, rate: 1, matchableTrips: 0 };
          }
          if (rawTrips.length) {
            await TripUpdate.create({ snapshotAt, feedTimestamp: tuFeedTs, trips: rawTrips });
          }
        }
      } catch (err) {
        console.error('[poller] GTFS-RT trip updates error:', err.message);
      }
    } else if (GTFS_TRIP_UPDATES_ENABLED && gtfsTripUpdatesRes) {
      console.error('[poller] GTFS-RT trip updates fetch error:', gtfsTripUpdatesRes.reason?.message);
    }

    // Bus schedule adherence (GTFS-RT trip updates) — fetched every ~60s (Fix 6)
    if (fetchBusTu && gtfsBusTripUpdatesRes?.status === 'fulfilled') {
      try {
        const { feedTimestamp: busTuFeedTs, feedTimestampSec: busFeedTsSec, trips: busRawTrips } =
          decodeBusTripUpdates(gtfsBusTripUpdatesRes.value.data);
        feedHealth.record('busTripUpdates', { fetchedAt: snapshotAt, feedTimestamp: busTuFeedTs });

        const busVersions = await GtfsVersion.find(
          { status: { $in: ['active', 'previous'] }, mode: 'bus' },
          { _id: 1, status: 1, feedDate: 1 },
        ).lean();

        const versionIds = busVersions.map(v => v._id);

        // Partition SCHEDULED trips into active (have future STUs) and inactive (Fix 2)
        const busScheduledTrips = busRawTrips.filter(t =>
          t.scheduleRelationship == null || t.scheduleRelationship === 0
        );
        const inactiveTrips = busScheduledTrips.filter(t => !t.refCandidates || t.refCandidates.length === 0);
        const activeTrips   = busScheduledTrips.filter(t => t.refCandidates && t.refCandidates.length > 0);
        const nonScheduled  = busRawTrips.filter(t =>
          t.scheduleRelationship != null && t.scheduleRelationship !== 0
        );
        const inactiveNoVehicle = inactiveTrips.filter(t => !t.vehicleId).length;
        console.log(`[poller] Bus inactive: ${inactiveTrips.length} (${inactiveNoVehicle} also no vehicle)`);

        // scheduleMatchRate: fraction of SCHEDULED tripIds that exist in GtfsTrip (Fix 1)
        const scheduledTripIds = busScheduledTrips.map(t => t.tripId).filter(Boolean);
        let scheduleMatchRate = 1;
        if (busVersions.length && scheduledTripIds.length) {
          const matchedTripIds = await GtfsTrip.distinct('tripId', {
            version: { $in: versionIds },
            tripId:  { $in: scheduledTripIds },
          });
          scheduleMatchRate = scheduledTripIds.length > 0
            ? matchedTripIds.length / scheduledTripIds.length : 1;
        }
        const busDegraded = scheduleMatchRate < 0.80;
        lastScheduleMatch.bus = busVersions.length
          ? { snapshotAt, rate: scheduleMatchRate, matchableTrips: scheduledTripIds.length }
          : { snapshotAt, rate: null, matchableTrips: scheduledTripIds.length, reason: 'no active bus schedule version' };
        if (busDegraded && scheduledTripIds.length > 0) {
          console.warn(`[poller] Bus scheduleMatchRate degraded: ${(scheduleMatchRate * 100).toFixed(1)}%`);
        }

        let busMatchedActive = 0;
        let busMatchedPrevious = 0;

        if (busVersions.length && activeTrips.length) {
          // Cache-based stop-time lookup (Fix 7)
          const { schedMap: busSchedMap, matchedActive, matchedPrevious } =
            await lookupBusScheduledTimesV2(activeTrips, busVersions);
          busMatchedActive   = matchedActive;
          busMatchedPrevious = matchedPrevious;

          if (busMatchedPrevious > 0) {
            const prevVer = busVersions.find(v => v.status === 'previous');
            if (prevVer) {
              await GtfsVersion.updateOne({ _id: prevVer._id }, { $set: { lastMatchAt: new Date() } });
            }
          }

          // Compute delay for each active trip; fall back to trip-level delay (Fix 3b)
          const disagreements = [];
          for (const trip of activeTrips) {
            if (trip.refStopSequence != null) {
              const entry = busSchedMap.get(`${trip.tripId}:${trip.refStopSequence}`);
              if (entry) {
                const row = entry.row;
                const dateStr = trip.startDate
                  ? `${trip.startDate.slice(0, 4)}-${trip.startDate.slice(4, 6)}-${trip.startDate.slice(6, 8)}`
                  : new Date(busTuFeedTs).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
                const scheduledSec = row.arrivalSec ?? row.departureSec;
                const scheduledTimeSec = Math.floor(gtfsToUtc(dateStr, scheduledSec).getTime() / 1000);
                const timepointDelay = trip.refActualTimeSec - scheduledTimeSec;
                trip.delaySeconds = timepointDelay;
                trip.delayLabel   = classifyBusDelay(timepointDelay);
                trip.delayMethod  = 'timepoint';
                // Log disagreements > 60s between timepoint and trip-level delay (max 3 samples)
                if (trip.tripDelay !== null && Math.abs(timepointDelay - trip.tripDelay) > 60) {
                  if (disagreements.length < 3) {
                    disagreements.push(`${trip.tripId}: tp=${timepointDelay} td=${trip.tripDelay}`);
                  }
                }
              }
            } else if (trip.tripDelay !== null) {
              // Trip-level delay fallback (Fix 3b)
              trip.delaySeconds = trip.tripDelay;
              trip.delayLabel   = classifyBusDelay(trip.tripDelay);
              trip.delayMethod  = 'tripDelay';
            }
          }
          if (disagreements.length > 0) {
            console.log(`[poller] Bus delay disagreements (>60s): ${disagreements.join('; ')}`);
          }
        } else if (!busVersions.length) {
          console.warn('[poller] No active bus GTFS static version — skipping bus delay computation');
        }

        // coverageRate = active trips with delay ÷ all active trips
        const activeTripsWithDelay = activeTrips.filter(t => t.delaySeconds != null).length;
        const coverageRate = activeTrips.length > 0 ? activeTripsWithDelay / activeTrips.length : 1;

        // Select current trip per vehicle (Fix 4)
        const currentTripIds = selectCurrentTrips(activeTrips, busFeedTsSec);

        // Storage budget: populate buses array only every 5 fetch cycles (~5 min) (Fix 5)
        busCycleCount++;
        const includeBuses = (busCycleCount % 5 === 0);
        const busDetailAt  = includeBuses ? snapshotAt : null;

        try {
          const busSas = computeBusScheduleAdherence(
            [...activeTrips, ...nonScheduled],
            busDegraded,
            coverageRate,
            { inactiveCount: inactiveTrips.length, currentTripIds },
          );
          await BusScheduleAdherenceSnapshot.create({
            snapshotAt,
            feedTimestamp: busTuFeedTs,
            ...busSas,
            buses:        includeBuses ? busSas.buses : [],
            busDetailAt,
            scheduleMatchRate,
            matchedActive: busMatchedActive,
            matchedPrevious: busMatchedPrevious,
          });
        } catch (err) {
          console.error('[poller] BusScheduleAdherence computation error:', err.message);
        }
      } catch (err) {
        console.error('[poller] GTFS-RT bus trip updates error:', err.message);
      }
    } else if (fetchBusTu && gtfsBusTripUpdatesRes) {
      console.error('[poller] GTFS-RT bus trip updates fetch error:', gtfsBusTripUpdatesRes.reason?.message);
    }

    // Compute and persist headway adherence if we have train positions
    if (trainPositions.length) {
      try {
        const standardRoutes = await railGeometry.getStandardRoutes();
        const adherence = computeAdherence(trainPositions, standardRoutes);
        await AdherenceSnapshot.create({ snapshotAt, ...adherence });
        lastRail.headway = adherence;
      } catch (err) {
        console.error('Adherence computation error:', err.message);
      }
    }

    // Alert engine — isolated so an alert failure never affects polling
    try {
      await runAlertCycle({
        now: new Date(),
        snapshotAt,
        flags: ALERT_FLAGS,
        data: {
          trainPositions,
          rail: { ...lastRail, trips: railTripsThisCycle },
          scheduleMatch: { ...lastScheduleMatch },
        },
      });
    } catch (err) {
      console.error('[alerts] evaluation error:', err.message);
    }

    console.log(`[${snapshotAt.toISOString()}] Snapshot stored`);
  } catch (err) {
    console.error('Polling error:', err.message);
  }
}

function startPolling() {
  if (!POLLER_ENABLED) {
    console.log('[poller] POLLER_ENABLED=false — polling and schedule loader disabled');
    return;
  }
  fetchAndStore();
  cron.schedule('*/30 * * * * *', fetchAndStore);
  wmataUsage.scheduleDailyReset();
  wmataUsage.scheduleHourlyLog();
}

module.exports = { startPolling, fetchAndStore, computeScheduleAdherence, partitionInactiveRailTrips, computeAdherence, lookupScheduledTimes, computeBusScheduleAdherence, lookupBusScheduledTimes, lookupBusScheduledTimesV2, classifyBusDelay, selectCurrentTrips };
