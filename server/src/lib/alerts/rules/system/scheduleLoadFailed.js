'use strict';

const MODE_LABEL = { rail: 'Rail', bus: 'Bus' };
const hoursSince = (now, at) => (now.getTime() - new Date(at).getTime()) / 3600000;

/**
 * system.schedule_load_failed — per mode with its schedule enabled:
 *   critical: no successful load/check of the upstream feed in ALERT_SCHEDULE_NO_SUCCESS_HOURS (30)
 *             — covers "the 3 AM reload never ran" (machine asleep) as well as repeated failures
 *   warning:  the latest load attempt failed (reason in the message)
 *
 * A successful check = an attempt that activated, staged a pending version, or found the feed
 * unchanged. The active version's lastCheckedAt/loadedAt also count, so the first deploy (no
 * attempt history yet) doesn't alert. A load still running is no new information.
 * Never suppressed: requires no health checks.
 */
function createScheduleLoadFailedRule(config) {
  const c = config.schedule;
  return {
    id: 'system.schedule_load_failed',
    openAfter: 2,
    resolveAfter: 2,
    requires: [],
    evaluate({ data, now }) {
      const modes = data?.schedule?.modes;
      if (!modes) return [];
      const findings = [];
      for (const [mode, s] of Object.entries(modes)) {
        const label = MODE_LABEL[mode] ?? mode;
        const okTimes = [s.lastSuccess?.startedAt, s.active?.lastCheckedAt, s.active?.loadedAt]
          .filter(Boolean).map(d => new Date(d).getTime());
        const lastOkAt = okTimes.length ? new Date(Math.max(...okTimes)) : null;
        const ageH = lastOkAt ? hoursSince(now, lastOkAt) : null;
        const last = s.lastAttempt;
        const running = last?.outcome === 'running';

        const details = {
          mode,
          lastSuccessAt: lastOkAt ? lastOkAt.toISOString() : null,
          hoursSinceSuccess: ageH == null ? null : Math.round(ageH * 10) / 10,
          thresholdHours: c.noSuccessHours,
          lastAttempt: last ? {
            startedAt: last.startedAt, trigger: last.trigger, outcome: last.outcome,
            reason: last.reason ?? null, step: last.step ?? null,
          } : null,
          activeFeedDate: s.active?.feedDate ?? null,
        };

        if (ageH == null ? !running : ageH > c.noSuccessHours) {
          findings.push({
            type: 'system.schedule_load_failed',
            mode: 'system',
            scope: { kind: 'system', id: `schedule:${mode}` },
            severity: 'critical',
            title: ageH == null
              ? `${label} schedule has never loaded`
              : `${label} schedule not refreshed in ${Math.round(ageH)} h`,
            message: (ageH == null
              ? `No ${mode} GTFS static version is loaded and no load has succeeded.`
              : `The last successful ${mode} GTFS static load/check was ${Math.round(ageH)} h ago (threshold ${c.noSuccessHours} h); schedule-based alerts may be working from an outdated feed.`)
              + (last?.outcome === 'failed' ? ` Latest attempt failed: ${last.reason ?? 'unknown error'}.` : ''),
            details,
          });
        } else if (last?.outcome === 'failed') {
          findings.push({
            type: 'system.schedule_load_failed',
            mode: 'system',
            scope: { kind: 'system', id: `schedule:${mode}` },
            severity: 'warning',
            title: `${label} schedule load failed`,
            message: `The latest ${mode} GTFS static load (${last.trigger}) failed: ${last.reason ?? 'unknown error'}. `
              + `The active version stays in use; last success ${Math.round(ageH)} h ago.`,
            details,
          });
        }
      }
      return findings;
    },
  };
}

module.exports = { createScheduleLoadFailedRule };
