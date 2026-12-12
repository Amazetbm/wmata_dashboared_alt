'use strict';
const { isServiceHours } = require('../../../serviceHours');
const { enabledFeeds } = require('../../healthChecks');

const FEED_LABELS = {
  trainPositions:       'Train positions',
  railTripUpdates:      'Rail trip updates (GTFS-RT)',
  busTripUpdates:       'Bus trip updates (GTFS-RT)',
  railVehiclePositions: 'Rail vehicle positions (GTFS-RT)',
  busVehiclePositions:  'Bus vehicle positions (GTFS-RT)',
  elevatorIncidents:    'Elevator outages',
};

/**
 * system.feed_stale — one warning per enabled feed whose latest data is older
 * than ALERT_FEED_STALE_SEC, during service hours only (5 AM – 1 AM ET).
 */
function evaluate({ now, feeds, flags, config }) {
  if (!isServiceHours(now)) return [];
  const threshold = config.feedStaleSec;
  const findings = [];

  for (const feed of enabledFeeds(flags)) {
    const ageSec = Math.round(feeds.ageSec(feed, now));
    if (ageSec <= threshold) continue;
    const lastDataAt = feeds.lastDataAt(feed);
    const label = FEED_LABELS[feed] || feed;
    findings.push({
      type: 'system.feed_stale',
      mode: 'system',
      scope: { kind: 'system', id: feed },
      severity: 'warning',
      title: `${label} feed is stale`,
      message: lastDataAt
        ? `No fresh ${label.toLowerCase()} data for ${Math.round(ageSec / 60)} min (threshold ${threshold}s).`
        : `No ${label.toLowerCase()} data received since startup (${ageSec}s).`,
      details: {
        feed,
        ageSec,
        thresholdSec: threshold,
        lastDataAt: lastDataAt ? new Date(lastDataAt).toISOString() : null,
      },
    });
  }
  return findings;
}

module.exports = {
  id: 'system.feed_stale',
  openAfter: 2,
  resolveAfter: 3,
  requires: [],
  evaluate,
};
