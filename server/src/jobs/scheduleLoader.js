'use strict';

const cron = require('node-cron');
const GtfsVersion = require('../models/GtfsVersion');
const {
  loadGtfsStatic,
  computeAndStoreMeta,
  cleanupPreviousVersions,
  activatePendingIfDue,
  getBusMinStopTimes,
} = require('../lib/gtfsStatic/loader');

const ENABLED_FLAGS = {
  rail: process.env.GTFS_RAIL_SCHEDULE === 'true',
  bus:  process.env.GTFS_BUS_SCHEDULE  === 'true',
};
const POLLER_ENABLED = process.env.POLLER_ENABLED !== 'false';

function staleCheckHours() {
  const n = parseInt(process.env.GTFS_STALE_CHECK_HOURS, 10);
  return Number.isFinite(n) && n > 0 ? n : 24;
}

/**
 * Initialise the GTFS static schedule loader for the given mode.
 * Called once after MongoDB connects.  No-op when the feature flag is off.
 *
 * @param {'rail'|'bus'} [mode='rail']
 * @param {{ now?: Date }} [opts]  injected clock for tests
 */
async function init(mode = 'rail', { now = new Date() } = {}) {
  const enabled = ENABLED_FLAGS[mode] ?? false;
  if (!enabled) return;
  if (!POLLER_ENABLED) {
    console.log(`[scheduleLoader] POLLER_ENABLED=false — ${mode} schedule loader disabled`);
    return;
  }

  // Migrate existing docs that pre-date the mode field (rail only — bus never had undifferentiated docs)
  if (mode === 'rail') {
    const migrated = await GtfsVersion.updateMany(
      { mode: { $exists: false } },
      { $set: { mode: 'rail' } }
    );
    if (migrated.modifiedCount > 0) {
      console.log(`[scheduleLoader] Migrated ${migrated.modifiedCount} GtfsVersion doc(s) to mode=rail`);
    }
  }

  // Bus: a pending version may have become due while the process was down
  if (mode === 'bus') {
    await runActivationCheck(mode);
  }

  const active = await GtfsVersion.findOne({ status: 'active', mode }).sort({ loadedAt: -1 });

  // Prune expired previous versions (mode-scoped)
  await cleanupPreviousVersions(mode).catch(err =>
    console.error(`[scheduleLoader] cleanupPreviousVersions(${mode}) failed:`, err.message));

  // Backfill meta if the active version was loaded before computeAndStoreMeta was added
  if (active && !active.meta?.computedAt) {
    console.log(`[scheduleLoader] Backfilling meta for existing active ${mode} version…`);
    computeAndStoreMeta(active._id, active.meta?.feedVersion || '', mode)
      .catch(err => console.error(`[scheduleLoader] Meta backfill (${mode}) failed:`, err.message));
  }

  if (mode === 'rail') {
    // Check for deprecated env var
    if (process.env.GTFS_FORCE_RELOAD === 'true') {
      console.warn('[scheduleLoader] GTFS_FORCE_RELOAD is deprecated — use GTFS_RAIL_SCHEDULE_FORCE_RELOAD');
    }
  }

  const forceEnvKey = mode === 'rail' ? 'GTFS_RAIL_SCHEDULE_FORCE_RELOAD' : 'GTFS_BUS_SCHEDULE_FORCE_RELOAD';
  const forceReload = process.env[forceEnvKey] === 'true'
    || (mode === 'rail' && process.env.GTFS_FORCE_RELOAD === 'true');

  if (forceReload) {
    console.log(`[scheduleLoader] Force reload requested for ${mode} — triggering reload`);
    runLoad(mode, { force: true }).catch(err => console.error(`[scheduleLoader] Force reload (${mode}) failed:`, err.message));
  } else if (!active) {
    console.log(`[scheduleLoader] No active ${mode} GTFS version — triggering immediate load`);
    runLoad(mode).catch(err => console.error(`[scheduleLoader] Initial load (${mode}) failed:`, err.message));
  } else {
    // The 3 AM cron only fires if the process is up at 3 AM. When the active version hasn't been
    // checked against upstream recently, check now (non-forced: an unchanged feed is a no-op).
    const checkedAt = active.lastCheckedAt ?? active.loadedAt;
    const sinceCheckHours = (now.getTime() - checkedAt.getTime()) / 3600000;
    if (sinceCheckHours > staleCheckHours()) {
      console.log(`[scheduleLoader] Active ${mode} version (feedDate=${active.feedDate}) last checked ${Math.round(sinceCheckHours)}h ago — checking for a newer feed now`);
      runLoad(mode).catch(err => console.error(`[scheduleLoader] Stale-check load (${mode}) failed:`, err.message));
    } else {
      const cronTime = mode === 'bus' ? '3:30 AM' : '3:00 AM';
      console.log(`[scheduleLoader] Active ${mode} version present (feedDate=${active.feedDate}, last checked ${Math.round(sinceCheckHours)}h ago) — deferring to ${cronTime} cron`);
    }
  }

  // Daily reload — rail at 3 AM ET, bus at 3:30 AM ET (staggered to avoid concurrent loads)
  const cronExpr = mode === 'bus' ? '30 3 * * *' : '0 3 * * *';
  cron.schedule(cronExpr, () => {
    console.log(`[scheduleLoader] Running daily ${mode} GTFS static reload`);
    runLoad(mode).catch(err => console.error(`[scheduleLoader] Daily reload (${mode}) failed:`, err.message));
  }, { timezone: 'America/New_York' });

  // Bus: activate a pending (future-dated) version at its activateAt — checked every minute
  if (mode === 'bus') {
    cron.schedule('* * * * *', () => {
      runActivationCheck(mode);
    }, { timezone: 'America/New_York' });
  }
}

/** Activate a due pending version; never throws (runs from cron and startup). */
async function runActivationCheck(mode) {
  try {
    const result = await activatePendingIfDue(mode, { now: new Date() });
    if (result?.activated) {
      console.log(`[scheduleLoader] ${mode} pending version ${result.versionId} activated`);
    }
  } catch (err) {
    console.error(`[scheduleLoader] ${mode} pending activation failed:`, err.message);
  }
}

async function runLoad(mode, opts = {}) {
  try {
    const loadOpts = { ...opts, mode };
    // Optional explicit override; when unset the loader applies the relative rule
    // (≥ 50% of the active version's stop_times, floor 100000 with no active version).
    if (mode === 'bus' && loadOpts.minStopTimeCount == null) {
      const override = getBusMinStopTimes();
      if (override != null) loadOpts.minStopTimeCount = override;
    }
    const result = await loadGtfsStatic(loadOpts);
    if (result.skipped) {
      console.log(`[scheduleLoader] ${mode} feed unchanged, no reload needed`);
    } else if (result.pendingVersionId) {
      console.log(`[scheduleLoader] ${mode} load complete, version ${result.pendingVersionId} pending until ${result.activateAt.toISOString()}`);
    } else {
      console.log(`[scheduleLoader] ${mode} load complete, new version: ${result.newVersionId}`);
    }
  } catch (err) {
    console.error(`[scheduleLoader] ${mode} load error:`, err.message);
    throw err;
  }
}

module.exports = { init };
