'use strict';

const cron = require('node-cron');
const GtfsVersion = require('../models/GtfsVersion');
const {
  loadGtfsStatic,
  computeAndStoreMeta,
  cleanupPreviousVersions,
  activatePendingIfDue,
  getBusMinStopTimes,
  getLoadTimeoutMs,
  isLoadInProgress,
} = require('../lib/gtfsStatic/loader');
const GtfsLoadAttempt = require('../models/GtfsLoadAttempt');
const { SUCCESS_OUTCOMES, markInterruptedAttempts } = require('../lib/gtfsStatic/loadAttempts');

const ENABLED_FLAGS = {
  rail: process.env.GTFS_RAIL_SCHEDULE === 'true',
  bus:  process.env.GTFS_BUS_SCHEDULE  === 'true',
};
const POLLER_ENABLED = process.env.POLLER_ENABLED !== 'false';

/** Hourly catch-up reloads a mode whose last successful check is older than this (GTFS_CATCHUP_HOURS). */
function catchUpHours(env = process.env) {
  const n = parseFloat(env.GTFS_CATCHUP_HOURS);
  return Number.isFinite(n) && n >= 0 ? n : 26;
}

/** Catch-up cron minute per mode: clear of the poller's :00/:30 bursts and of each other. */
const CATCHUP_CRON = { rail: '17 * * * *', bus: '47 * * * *' };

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

  // Attempts left 'running' by a process that died mid-load (older than the load timeout)
  try {
    const n = await markInterruptedAttempts(mode, new Date(now.getTime() - getLoadTimeoutMs()), now);
    if (n) console.warn(`[scheduleLoader] Marked ${n} interrupted ${mode} load attempt(s) as failed`);
  } catch (err) {
    console.error(`[scheduleLoader] interrupted-attempt check (${mode}) failed:`, err.message);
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
    runLoad(mode, { force: true, trigger: 'force-env' }).catch(err => console.error(`[scheduleLoader] Force reload (${mode}) failed:`, err.message));
  } else if (!active) {
    console.log(`[scheduleLoader] No active ${mode} GTFS version — triggering immediate load`);
    runLoad(mode, { trigger: 'startup' }).catch(err => console.error(`[scheduleLoader] Initial load (${mode}) failed:`, err.message));
  } else {
    // The 3 AM cron only fires if the process is up at 3 AM. When the active version hasn't been
    // checked against upstream recently, check now (non-forced: an unchanged feed is a no-op).
    const checkedAt = active.lastCheckedAt ?? active.loadedAt;
    const sinceCheckHours = (now.getTime() - checkedAt.getTime()) / 3600000;
    if (sinceCheckHours > staleCheckHours()) {
      console.log(`[scheduleLoader] Active ${mode} version (feedDate=${active.feedDate}) last checked ${Math.round(sinceCheckHours)}h ago — checking for a newer feed now`);
      runLoad(mode, { trigger: 'startup' }).catch(err => console.error(`[scheduleLoader] Stale-check load (${mode}) failed:`, err.message));
    } else {
      const cronTime = mode === 'bus' ? '3:30 AM' : '3:00 AM';
      console.log(`[scheduleLoader] Active ${mode} version present (feedDate=${active.feedDate}, last checked ${Math.round(sinceCheckHours)}h ago) — deferring to ${cronTime} cron`);
    }
  }

  // Daily reload — rail at 3 AM ET, bus at 3:30 AM ET (staggered to avoid concurrent loads)
  const cronExpr = mode === 'bus' ? '30 3 * * *' : '0 3 * * *';
  cron.schedule(cronExpr, () => {
    console.log(`[scheduleLoader] Running daily ${mode} GTFS static reload`);
    runLoad(mode, { trigger: 'cron' }).catch(err => console.error(`[scheduleLoader] Daily reload (${mode}) failed:`, err.message));
  }, { timezone: 'America/New_York' });

  // Hourly catch-up: the daily cron doesn't fire while the machine sleeps, and Docker resumes
  // containers on wake without re-running these startup checks.
  cron.schedule(CATCHUP_CRON[mode], () => {
    runCatchUp(mode).catch(err => console.error(`[scheduleLoader] Catch-up (${mode}) failed:`, err.message));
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

/**
 * Reload now if the mode's last successful check of the upstream feed is older than
 * GTFS_CATCHUP_HOURS (26), or there is no active version at all. Non-forced, so an unchanged
 * feed is a cheap skipped-same-hash attempt. Never throws.
 *
 * @param {'rail'|'bus'} mode
 * @param {{ now?: Date, thresholdHours?: number }} [opts]
 * @returns {Promise<{ ran: boolean, reason: string, ageHours: number|null }>}
 */
async function runCatchUp(mode, { now = new Date(), thresholdHours = catchUpHours() } = {}) {
  if (isLoadInProgress(mode)) return { ran: false, reason: 'load in progress', ageHours: null };
  try {
    const [active, lastSuccess] = await Promise.all([
      GtfsVersion.findOne({ status: 'active', mode }).sort({ loadedAt: -1 }).lean(),
      GtfsLoadAttempt.findOne({ mode, outcome: { $in: SUCCESS_OUTCOMES } }).sort({ startedAt: -1 }).lean(),
    ]);
    const candidates = [lastSuccess?.startedAt, active?.lastCheckedAt, active?.loadedAt]
      .filter(Boolean).map(d => new Date(d).getTime());
    const lastOkMs = candidates.length ? Math.max(...candidates) : null;
    const ageHours = lastOkMs == null ? null : (now.getTime() - lastOkMs) / 3600000;

    let reason;
    if (!active) reason = 'no active version';
    else if (ageHours > thresholdHours) reason = `last successful check ${Math.round(ageHours)}h ago (> ${thresholdHours}h)`;
    else return { ran: false, reason: 'recent', ageHours };

    console.log(`[scheduleLoader] ${mode} catch-up: ${reason} — reloading now`);
    try {
      await runLoad(mode, { trigger: 'catchup' });
    } catch (err) {
      // runLoad logged it; the attempt is recorded as failed
    }
    return { ran: true, reason, ageHours };
  } catch (err) {
    console.error(`[scheduleLoader] ${mode} catch-up check failed:`, err.message);
    return { ran: false, reason: `error: ${err.message}`, ageHours: null };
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
    if (err.code === 'LOAD_IN_PROGRESS') {
      console.log(`[scheduleLoader] ${mode} load already in progress — skipping (${opts.trigger ?? 'manual'})`);
      return;
    }
    console.error(`[scheduleLoader] ${mode} load error:`, err.message);
    throw err;
  }
}

module.exports = { init, runCatchUp, catchUpHours, CATCHUP_CRON };
