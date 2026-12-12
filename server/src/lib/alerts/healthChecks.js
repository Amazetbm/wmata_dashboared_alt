'use strict';

/**
 * Which feeds the poller fetches, given its feature flags.
 * trainPositions (legacy JSON feed) is always fetched.
 * @param {object} flags
 * @returns {string[]}
 */
function enabledFeeds(flags = {}) {
  const feeds = ['trainPositions'];
  if (flags.railTripUpdates)      feeds.push('railTripUpdates');
  if (flags.busTripUpdates)       feeds.push('busTripUpdates');
  if (flags.railVehiclePositions) feeds.push('railVehiclePositions');
  if (flags.busVehiclePositions)  feeds.push('busVehiclePositions');
  if (flags.elevators)            feeds.push('elevatorIncidents');
  return feeds;
}

function isFresh(feeds, feed, now, thresholdSec) {
  return feeds.ageSec(feed, now) <= thresholdSec;
}

/**
 * Rail schedule matching is usable: the latest rail schedule-adherence result is recent and
 * not degraded. When this is false, schedule-based rail rules are suppressed rather than
 * reporting every trip as missed.
 *
 * @param {{ snapshotAt: Date, coverageRate: number|null }|null|undefined} latest  this process's latest result
 * @param {Date} now
 * @param {{ matchMaxAgeSec: number, matchMinRate: number }} railCfg
 */
function isRailScheduleMatchHealthy(latest, now, railCfg) {
  if (!latest || !latest.snapshotAt) return false;
  const ageSec = (now.getTime() - new Date(latest.snapshotAt).getTime()) / 1000;
  if (ageSec > railCfg.matchMaxAgeSec) return false;
  return (latest.coverageRate ?? 0) >= railCfg.matchMinRate;
}

/**
 * Health checks used by the engine's `requires` mechanism. feed_stale uses the
 * same ageSec() so an alert and the suppression it causes can't disagree.
 *
 * @param {{ feeds, flags, now: Date, config, scheduleLoaded?: { rail?: boolean, bus?: boolean },
 *           railScheduleMatch?: { snapshotAt: Date, coverageRate: number|null }|null }} args
 * @returns {Record<string, boolean>}
 */
function computeHealth({ feeds, flags = {}, now, config, scheduleLoaded = {}, railScheduleMatch = null }) {
  const t = config.feedStaleSec;
  const fresh = feed => isFresh(feeds, feed, now, t);

  const railTripUpdatesFresh = !!flags.railTripUpdates && fresh('railTripUpdates');
  const busTripUpdatesFresh  = !!flags.busTripUpdates  && fresh('busTripUpdates');

  const railFeedFresh = fresh('trainPositions')
    && (!flags.railTripUpdates || railTripUpdatesFresh);

  const busParts = [];
  if (flags.busVehiclePositions) busParts.push(fresh('busVehiclePositions'));
  if (flags.busTripUpdates)      busParts.push(busTripUpdatesFresh);
  const busFeedFresh = busParts.length > 0 && busParts.every(Boolean);

  const railScheduleHealthy = !!flags.railSchedule && !!scheduleLoaded.rail;

  return {
    railFeedFresh,
    busFeedFresh,
    railTripUpdatesFresh,
    busTripUpdatesFresh,
    railScheduleHealthy,
    busScheduleHealthy:  !!flags.busSchedule  && !!scheduleLoaded.bus,
    railScheduleMatchHealthy: railScheduleHealthy
      && !!config.rail && isRailScheduleMatchHealthy(railScheduleMatch, now, config.rail),
    // Requires real data, not just "recently booted": an empty outage list before the first
    // fetch would otherwise read as every elevator back in service.
    railElevatorFeedFresh: !!flags.elevators && feeds.lastDataAt('elevatorIncidents') != null
      && fresh('elevatorIncidents'),
  };
}

module.exports = { computeHealth, enabledFeeds, isRailScheduleMatchHealthy };
