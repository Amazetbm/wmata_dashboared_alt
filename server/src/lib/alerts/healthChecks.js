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
  return feeds;
}

function isFresh(feeds, feed, now, thresholdSec) {
  return feeds.ageSec(feed, now) <= thresholdSec;
}

/**
 * Health checks used by the engine's `requires` mechanism. feed_stale uses the
 * same ageSec() so an alert and the suppression it causes can't disagree.
 *
 * @param {{ feeds, flags, now: Date, config, scheduleLoaded?: { rail?: boolean, bus?: boolean } }} args
 * @returns {Record<string, boolean>}
 */
function computeHealth({ feeds, flags = {}, now, config, scheduleLoaded = {} }) {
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

  return {
    railFeedFresh,
    busFeedFresh,
    railTripUpdatesFresh,
    busTripUpdatesFresh,
    railScheduleHealthy: !!flags.railSchedule && !!scheduleLoaded.rail,
    busScheduleHealthy:  !!flags.busSchedule  && !!scheduleLoaded.bus,
  };
}

module.exports = { computeHealth, enabledFeeds };
