'use strict';

/** Mongo reads for the schedule context are cached this long (rules run every 30 s). */
const CACHE_MS = 60 * 1000;

/**
 * Build the schedule context the system.schedule_* rules read. Deliberately independent of the
 * *ScheduleHealthy / *ScheduleMatchHealthy checks — these rules report exactly the failures that
 * make those checks false, so they must not be suppressed by them.
 *
 * Per enabled mode (GTFS_RAIL_SCHEDULE / GTFS_BUS_SCHEDULE):
 *   lastAttempt, lastSuccess — GtfsLoadAttempt docs (null when none)
 *   active, pending          — GtfsVersion summaries (null when none)
 *   match                    — latest in-process schedule-match result from the poller
 *
 * @param {{ GtfsLoadAttempt, GtfsVersion, successOutcomes: string[] }} deps
 */
function createScheduleContextBuilder({ GtfsLoadAttempt, GtfsVersion, successOutcomes }) {
  let cache = null; // { at: number, key: string, value }

  async function loadMode(mode) {
    const [lastAttempt, lastSuccess, active, pending] = await Promise.all([
      GtfsLoadAttempt.findOne({ mode }).sort({ startedAt: -1 }).lean(),
      GtfsLoadAttempt.findOne({ mode, outcome: { $in: successOutcomes } }).sort({ startedAt: -1 }).lean(),
      GtfsVersion.findOne({ mode, status: 'active' },
        { feedDate: 1, feedEndDate: 1, loadedAt: 1, lastCheckedAt: 1, 'meta.serviceDateRange': 1, 'meta.feedVersion': 1 })
        .sort({ loadedAt: -1 }).lean(),
      GtfsVersion.findOne({ mode, status: 'pending' }, { feedDate: 1, activateAt: 1 }).sort({ loadedAt: -1 }).lean(),
    ]);
    return {
      lastAttempt,
      lastSuccess,
      active: active ? {
        id: String(active._id),
        feedDate: active.feedDate,
        feedEndDate: active.feedEndDate || active.meta?.serviceDateRange?.end || null,
        feedVersion: active.meta?.feedVersion || null,
        loadedAt: active.loadedAt,
        lastCheckedAt: active.lastCheckedAt ?? null,
      } : null,
      pending: pending ? { feedDate: pending.feedDate, activateAt: pending.activateAt } : null,
    };
  }

  /**
   * @param {{ flags: object, now: Date, scheduleMatch?: { rail?: object|null, bus?: object|null } }} args
   * @returns {Promise<{ modes: Record<'rail'|'bus', object> }>}
   */
  return async function buildScheduleContext({ flags = {}, now, scheduleMatch = {} }) {
    const modes = ['rail', 'bus'].filter(m => (m === 'rail' ? flags.railSchedule : flags.busSchedule));
    const key = modes.join(',');
    if (!cache || cache.key !== key || now.getTime() - cache.at >= CACHE_MS || now.getTime() < cache.at) {
      const loaded = await Promise.all(modes.map(loadMode));
      cache = { at: now.getTime(), key, value: Object.fromEntries(modes.map((m, i) => [m, loaded[i]])) };
    }
    const out = {};
    for (const m of modes) out[m] = { ...cache.value[m], match: scheduleMatch[m] ?? null };
    return { modes: out };
  };
}

module.exports = { createScheduleContextBuilder, CACHE_MS };
