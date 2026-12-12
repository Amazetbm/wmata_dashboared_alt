'use strict';
const {
  versionsByServiceDate, classifyTrips, canceledByLine, serviceDatesAround,
} = require('./railTripTracker');

/**
 * Build the rail context the rail rules read. Uses only data the poller already has —
 * no WMATA calls. Schedule adherence, headway and elevators are the latest known values
 * (the health checks decide whether they're fresh enough to act on), so one failed fetch
 * doesn't read as "everything cleared".
 *
 * @param {object} inputs
 * @param {object[]|null} inputs.trips              decoded rail TU trips from THIS cycle (null if the fetch failed)
 * @param {object|null}   inputs.scheduleAdherence  latest { snapshotAt, coverageRate, degraded, lineSummaries }
 * @param {object|null}   inputs.headway            latest computeAdherence() result (with tracks)
 * @param {object[]|null} inputs.elevators          latest ElevatorIncidents array
 * @param {string[]}      [inputs.versionIds]       rail versions currently active/previous (cache pruning)
 * @param {Date} now
 * @param {{ tracker, getTripWindows: Function, pruneTripWindowCache?: Function, cfg: object }} deps
 */
async function buildRailContext(inputs, now, { tracker, getTripWindows, pruneTripWindowCache, cfg }) {
  const { trips = null, scheduleAdherence = null, headway = null, elevators = null, versionIds = [] } = inputs ?? {};

  if (trips) await tracker.record(trips, now);
  else await tracker.ensureLoaded(now);
  if (pruneTripWindowCache && versionIds.length) pruneTripWindowCache(versionIds);

  const observations = tracker.observations();
  const versionByDate = versionsByServiceDate(observations);

  // Expected trips for yesterday + today, each from the version that date's RT trips match
  const windows = [];
  for (const date of serviceDatesAround(now)) {
    const versionId = versionByDate.get(date.replace(/-/g, ''));
    if (!versionId) continue;
    windows.push(...await getTripWindows('rail', date, [versionId]));
  }
  const windowsByKey = new Map(windows.map(w => [w.key, w]));

  return {
    trips,
    scheduleAdherence,
    headway,
    elevators,
    coverageStart: tracker.coverageStart,
    tripStatus: classifyTrips({ windows, observations, now, coverageStart: tracker.coverageStart, cfg }),
    canceled: canceledByLine({ observations, now, windowsByKey, cfg }),
  };
}

module.exports = { buildRailContext };
