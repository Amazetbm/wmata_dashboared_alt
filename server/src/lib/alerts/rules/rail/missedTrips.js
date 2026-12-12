'use strict';
const { lineName, plural, tripList } = require('./format');

/**
 * rail.missed_trips — per line: scheduled trips that never had a train assigned by
 * scheduled end + grace, within the last window. Late starts are listed in details only.
 *
 * Presence in GTFS-RT is not evidence of service (WMATA lists every scheduled trip ahead
 * of time), so "missed" means no train was ever assigned. Suppressed whenever schedule
 * matching is unhealthy — otherwise every trip would look missed.
 */
function createMissedTripsRule(config) {
  const c = config.rail;
  return {
    id: 'rail.missed_trips',
    openAfter: 2,
    resolveAfter: 4,
    requires: ['railTripUpdatesFresh', 'railScheduleMatchHealthy'],
    evaluate({ data }) {
      const status = data?.rail?.tripStatus;
      if (!status) return [];
      const findings = [];
      for (const [line, s] of Object.entries(status)) {
        const n = s.missed.length;
        if (n < c.missedWarn) continue;
        findings.push({
          type: 'rail.missed_trips',
          mode: 'rail',
          scope: { kind: 'line', id: line },
          severity: n >= c.missedCrit ? 'critical' : 'warning',
          title: `${lineName(line)}: ${plural(n, 'missed trip')} in the last ${c.tripWindowMin} min`,
          message: `${n} of ${s.eligible} scheduled trips never had a train assigned `
            + `(checked at scheduled end + ${c.missedGraceMin} min). `
            + `${plural(s.late.length, 'other trip')} started more than ${c.lateStartGraceMin} min late.`,
          details: {
            missedCount: n,
            eligibleTrips: s.eligible,
            missedTrips: tripList(s.missed),
            lateStarts: tripList(s.late),
            windowMin: c.tripWindowMin,
          },
        });
      }
      return findings;
    },
  };
}

module.exports = { createMissedTripsRule };
