'use strict';
const { lineName, plural, tripList } = require('./format');

/**
 * rail.canceled_trips — per line: trips WMATA explicitly marked CANCELED (SR=3) in the last
 * window. Separate from missed trips. Doesn't need schedule matching: the cancellation comes
 * straight from GTFS-RT. Info at 1, warning at ALERT_RAIL_CANCELED_WARN.
 */
function createCanceledTripsRule(config) {
  const c = config.rail;
  return {
    id: 'rail.canceled_trips',
    openAfter: 2,
    resolveAfter: 4,
    requires: ['railTripUpdatesFresh'],
    evaluate({ data }) {
      const canceled = data?.rail?.canceled;
      if (!canceled) return [];
      return Object.entries(canceled)
        .filter(([, trips]) => trips.length > 0)
        .map(([line, trips]) => ({
          type: 'rail.canceled_trips',
          mode: 'rail',
          scope: { kind: 'line', id: line },
          severity: trips.length >= c.canceledWarn ? 'warning' : 'info',
          title: `${lineName(line)}: ${plural(trips.length, 'canceled trip')} in the last ${c.tripWindowMin} min`,
          message: `WMATA marked ${plural(trips.length, 'trip')} as canceled.`,
          details: {
            canceledCount: trips.length,
            canceledTrips: tripList(trips),
            windowMin: c.tripWindowMin,
          },
        }));
    },
  };
}

module.exports = { createCanceledTripsRule };
