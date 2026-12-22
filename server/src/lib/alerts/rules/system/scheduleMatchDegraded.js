'use strict';

const MODE_LABEL = { rail: 'Rail', bus: 'Bus' };
const TU_FEED = { rail: 'railTripUpdates', bus: 'busTripUpdates' };
const TU_FLAG = { rail: 'railTripUpdates', bus: 'busTripUpdates' };

/**
 * system.schedule_match_degraded — per mode with schedule + trip updates enabled, while that
 * mode's trip-update feed is fresh (a stale feed is system.feed_stale's job):
 *   - match rate below ALERT_SCHEDULE_MATCH_MIN_PCT (80) with ≥ ALERT_SCHEDULE_MATCH_MIN_TRIPS
 *     matchable trips → warning; 0% → critical
 *   - matching couldn't run (no active schedule version) → critical
 *   - no match result for ALERT_SCHEDULE_MATCH_MISSING_MIN (5) min despite fresh trip updates
 *     (e.g. the lookup keeps throwing) → warning
 * Sustained ALERT_SCHEDULE_MATCH_OPEN_CYCLES cycles before opening.
 *
 * Requires no health checks: it reports the very condition that makes
 * rail/busScheduleMatchHealthy false (which suppresses the schedule-based rules).
 */
function createScheduleMatchDegradedRule(config) {
  const c = config.schedule;
  return {
    id: 'system.schedule_match_degraded',
    openAfter: c.matchOpenCycles,
    resolveAfter: 6,
    requires: [],
    evaluate({ data, now, feeds, flags = {}, config: cfg }) {
      const modes = data?.schedule?.modes;
      if (!modes || !feeds) return [];
      const staleSec = cfg?.feedStaleSec ?? config.feedStaleSec;
      const findings = [];
      for (const [mode, s] of Object.entries(modes)) {
        if (!flags[TU_FLAG[mode]]) continue;
        if (feeds.lastDataAt(TU_FEED[mode]) == null || feeds.ageSec(TU_FEED[mode], now) > staleSec) continue;

        const label = MODE_LABEL[mode] ?? mode;
        const m = s.match;
        const ageMin = m?.snapshotAt ? (now.getTime() - new Date(m.snapshotAt).getTime()) / 60000 : null;
        const base = {
          type: 'system.schedule_match_degraded',
          mode: 'system',
          scope: { kind: 'system', id: `schedule_match:${mode}` },
        };
        const details = {
          mode,
          matchRatePct: m?.rate == null ? null : Math.round(m.rate * 1000) / 10,
          matchableTrips: m?.matchableTrips ?? null,
          thresholdPct: c.matchMinPct,
          resultAgeMin: ageMin == null ? null : Math.round(ageMin * 10) / 10,
          activeFeedDate: s.active?.feedDate ?? null,
        };

        if (!m || ageMin > c.matchMissingMin) {
          findings.push({
            ...base,
            severity: 'warning',
            title: `${label} schedule matching has stopped`,
            message: `${label} trip updates are arriving, but no schedule match result for `
              + `${ageMin == null ? 'this whole run' : `${Math.round(ageMin)} min`}. Schedule-based alerts are not running.`,
            details,
          });
          continue;
        }
        if (m.rate == null) {
          findings.push({
            ...base,
            severity: 'critical',
            title: `${label} schedule matching unavailable`,
            message: `${label} trips can't be matched to the schedule: ${m.reason ?? 'unknown reason'}. Schedule-based alerts are not running.`,
            details: { ...details, reason: m.reason ?? null },
          });
          continue;
        }
        if ((m.matchableTrips ?? 0) < c.matchMinTrips) continue;
        const pct = m.rate * 100;
        if (pct >= c.matchMinPct) continue;
        findings.push({
          ...base,
          severity: m.rate === 0 ? 'critical' : 'warning',
          title: `${label} schedule match rate ${Math.round(pct)}% (min ${c.matchMinPct}%)`,
          message: `Only ${Math.round(pct)}% of ${m.matchableTrips} ${mode} trips match the loaded schedule `
            + `(feed ${s.active?.feedDate ?? 'none'}). The feed may be outdated or WMATA changed trip IDs; `
            + `schedule-based alerts are suppressed while this lasts.`,
          details,
        });
      }
      return findings;
    },
  };
}

module.exports = { createScheduleMatchDegradedRule };
