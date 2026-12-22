'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const axios = require('axios');
const unzipper = require('unzipper');
const { parse: csvParse } = require('csv-parse');
const { DateTime } = require('luxon');
const { parseGtfsTime } = require('./timeUtils');

const GtfsVersion = require('../../models/GtfsVersion');
const GtfsRoute = require('../../models/GtfsRoute');
const GtfsStop = require('../../models/GtfsStop');
const GtfsCalendar = require('../../models/GtfsCalendar');
const GtfsCalendarDate = require('../../models/GtfsCalendarDate');
const GtfsTrip = require('../../models/GtfsTrip');
const GtfsStopTime = require('../../models/GtfsStopTime');
const { getServiceSummary } = require('./serviceCalendar');
const { startAttempt, finishAttempt } = require('./loadAttempts');

const FEED_URLS = {
  rail: 'https://api.wmata.com/gtfs/rail-gtfs-static.zip',
  bus:  'https://api.wmata.com/gtfs/bus-gtfs-static.zip',
};
const BATCH_SIZE = 500;

// Maps GTFS full route names → 2-letter WMATA line codes (rail only)
const ROUTE_TO_LINE = {
  RED:    'RD',
  BLUE:   'BL',
  GREEN:  'GR',
  YELLOW: 'YL',
  ORANGE: 'OR',
  SILVER: 'SV',
};

/**
 * Derive the legacy WMATA station code from a GTFS stop_id.
 *   STN_A15        → "A15"
 *   STN_A01_C01    → "A01"  (merged transfer-station IDs — take the primary code only)
 *   PF_A15_C       → "A15"
 *   anything else  → ""
 */
function deriveWmataCode(stopId) {
  if (stopId.startsWith('STN_')) {
    const suffix = stopId.slice(4);    // e.g. "A15" or "A01_C01"
    return suffix.split('_')[0];       // always the primary code
  }
  if (stopId.startsWith('PF_')) {
    const inner = stopId.slice(3);     // "A15_C"
    return inner.split('_')[0];        // "A15"
  }
  return '';
}

const ACTIVATION_TZ = 'America/New_York';

/** A new version must have at least this share of the active version's stop_times. */
const STOP_TIMES_MIN_RATIO = 0.5;
/** Absolute stop_times minimum when there is no active version to compare with. */
const STOP_TIMES_FLOOR = { bus: 100_000, rail: 1 };

/**
 * Optional bus stop_times override from GTFS_BUS_MIN_STOP_TIMES.
 * Unset → null (the relative rule applies); invalid (non-integer or ≤ 0) → warn and null.
 *
 * @param {object} [env=process.env]
 * @returns {number|null}
 */
function getBusMinStopTimes(env = process.env) {
  const raw = env.GTFS_BUS_MIN_STOP_TIMES;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.warn(`[gtfs-static] Invalid GTFS_BUS_MIN_STOP_TIMES=${JSON.stringify(raw)} — ignoring (relative rule applies)`);
    return null;
  }
  return n;
}

/**
 * Minimum stop_times a new version needs before activation:
 *   override  — explicit minStopTimeCount (bus: GTFS_BUS_MIN_STOP_TIMES), used as-is
 *   relative  — ≥ 50% of the mode's current active version (so a format change that shrinks
 *               the feed somewhat can't block activation, but a truncated feed still fails)
 *   floor     — no active version to compare with: bus 100000, rail 1 (= "has any stop_times")
 *
 * @param {string} mode
 * @param {mongoose.Types.ObjectId} versionId  the version being validated (excluded from "active")
 * @param {{ override?: number|null, ratio?: number, floor?: number }} [opts]
 * @returns {Promise<{ min: number, rule: 'override'|'relative'|'floor', activeCount: number|null }>}
 */
async function resolveMinStopTimes(mode, versionId, opts = {}) {
  if (opts.override != null) return { min: opts.override, rule: 'override', activeCount: null };
  const ratio = opts.ratio ?? STOP_TIMES_MIN_RATIO;
  const active = await GtfsVersion.findOne(
    { mode, status: 'active', _id: { $ne: versionId } },
    { _id: 1, 'meta.stopTimeCount': 1 },
  ).sort({ loadedAt: -1 }).lean();
  if (active) {
    const activeCount = active.meta?.stopTimeCount
      ?? await GtfsStopTime.countDocuments({ version: active._id });
    if (activeCount > 0) return { min: Math.ceil(ratio * activeCount), rule: 'relative', activeCount };
  }
  return { min: opts.floor ?? STOP_TIMES_FLOOR[mode] ?? 1, rule: 'floor', activeCount: null };
}

function describeStopTimesRule({ rule, activeCount }, mode, ratio = STOP_TIMES_MIN_RATIO) {
  if (rule === 'relative') return `relative: ${Math.round(ratio * 100)}% of active ${activeCount}`;
  if (rule === 'override') return mode === 'bus' ? 'override: GTFS_BUS_MIN_STOP_TIMES / minStopTimeCount' : 'override: minStopTimeCount';
  return 'floor: no active version';
}

/**
 * Activation instant for a feed: feed_start_date at 00:00 America/New_York.
 *
 * @param {string} feedDate  "YYYYMMDD"
 * @returns {Date}
 */
function computeActivateAt(feedDate) {
  return DateTime.fromFormat(feedDate, 'yyyyMMdd', { zone: ACTIVATION_TZ }).startOf('day').toJSDate();
}

/**
 * Validate that the newly-loaded feed has enough data before activating it.
 * Throws if any check fails — the version stays in 'loading' status.
 *
 * Bus only: when the sole failure is "feed starts in the future", returns
 * `{ startsInFuture: true }` instead of throwing so the caller can keep it as pending.
 *
 * @param {mongoose.Types.ObjectId} versionId
 * @param {object} [opts]
 * @param {string} [opts.mode]            'rail' or 'bus'
 * @param {number} [opts.minStations=95]  minimum number of distinct station codes required (rail only)
 * @param {number} [opts.minRoutes=100]   minimum bus routes (bus only); default 100
 * @param {number} [opts.minStopTimeCount] explicit stop_times minimum; bus default GTFS_BUS_MIN_STOP_TIMES,
 *                                         else relative to the active version (see resolveMinStopTimes)
 * @param {number} [opts.minStopTimeFloor] floor when there is no active version (tests)
 * @param {Date}   [opts.now]             injected clock (bus date checks)
 * @returns {Promise<{startsInFuture?: boolean}>}
 */
async function validateBeforeActivation(versionId, opts = {}) {
  const mode = opts.mode || 'rail';
  const override = opts.minStopTimeCount ?? (mode === 'bus' ? getBusMinStopTimes() : null);
  const stopTimesRule = await resolveMinStopTimes(mode, versionId, { override, floor: opts.minStopTimeFloor });
  const minStopTimeCount = stopTimesRule.min;

  /** Logs which stop_times rule applied and returns an error string when it failed. */
  const checkStopTimes = stopTimeCount => {
    const ok = stopTimeCount >= minStopTimeCount;
    console.log(`[gtfs-static] ${mode} stop_times check: ${stopTimeCount} ${ok ? '≥' : '<'} ${minStopTimeCount} `
      + `(${describeStopTimesRule(stopTimesRule, mode)}) — ${ok ? 'ok' : 'FAIL'}`);
    return ok ? null
      : `only ${stopTimeCount} stop_times (threshold: ${minStopTimeCount}, ${describeStopTimesRule(stopTimesRule, mode)})`;
  };

  if (mode === 'bus') {
    const minRoutes        = opts.minRoutes        ?? 100;
    const [routeCount, stopTimeCount, { serviceIds }, tripCount] = await Promise.all([
      GtfsRoute.countDocuments({ version: versionId }),
      GtfsStopTime.countDocuments({ version: versionId }),
      getServiceSummary(versionId),
      GtfsTrip.countDocuments({ version: versionId }),
    ]);
    const errors = [];
    if (routeCount < minRoutes)             errors.push(`only ${routeCount} routes (threshold: ${minRoutes})`);
    const stopTimesError = checkStopTimes(stopTimeCount);
    if (stopTimesError)                     errors.push(stopTimesError);
    if (serviceIds.length === 0)            errors.push('no active service IDs');
    if (tripCount === 0)                    errors.push('no trips');
    let startsInFuture = false;
    if (opts.feedDate && opts.feedEndDate) {
      const now = opts.now ?? new Date();
      const today = DateTime.fromJSDate(now).setZone(ACTIVATION_TZ).toFormat('yyyyMMdd');
      if (today < opts.feedDate)     startsInFuture = true;
      if (today > opts.feedEndDate)  errors.push(`feed has expired (feedEndDate=${opts.feedEndDate})`);
    }
    if (errors.length) {
      if (startsInFuture) errors.push(`feed starts in the future (feedDate=${opts.feedDate})`);
      throw new Error(`[gtfs-static] Bus validation failed: ${errors.join(', ')}`);
    }
    return startsInFuture ? { startsInFuture: true } : {};
  }

  // Rail validation
  const minStations = opts.minStations ?? 95;
  const [routeCount, stopTimeCount, { serviceIds }, stationCodes] = await Promise.all([
    GtfsRoute.countDocuments({ version: versionId }),
    GtfsStopTime.countDocuments({ version: versionId }),
    getServiceSummary(versionId),
    GtfsStop.distinct('wmataCode', { version: versionId, locationType: 1, wmataCode: { $ne: '' } }),
  ]);
  const errors = [];
  if (routeCount === 0)                    errors.push('no routes');
  if (stopTimeCount === 0)                 errors.push('no stop_times');
  else {
    const stopTimesError = checkStopTimes(stopTimeCount);
    if (stopTimesError)                    errors.push(stopTimesError);
  }
  if (serviceIds.length === 0)             errors.push('no active service IDs');
  if (stationCodes.length < minStations)   errors.push(`only ${stationCodes.length} stations mapped (threshold: ${minStations})`);
  if (errors.length) throw new Error(`[gtfs-static] Validation failed: ${errors.join(', ')}`);
  return {};
}

/**
 * Promote a version to active and demote the mode's other active version to previous.
 * Shared by the loader (immediately valid feed) and pending activation.
 *
 * @param {mongoose.Types.ObjectId} versionId
 * @param {string} mode
 * @param {Date} now
 * @param {object} [opts]
 * @param {boolean} [opts.alreadyActive]  versionId was already claimed as active by the caller
 * @returns {Promise<{demotedId: mongoose.Types.ObjectId|null}>}
 */
async function activateVersion(versionId, mode, now, opts = {}) {
  if (!opts.alreadyActive) {
    await GtfsVersion.updateOne({ _id: versionId }, { $set: { status: 'active', activateAt: null } });
  }
  console.log(`[gtfs-static] ${mode} version ${versionId} is now active`);

  // Demote every other active version of this mode. The newest becomes 'previous' (kept for
  // in-flight RT trips); any older ones are leftovers from an earlier partial swap and go to
  // 'stale', which cleanupPreviousVersions deletes.
  const oldActives = await GtfsVersion.find({ status: 'active', mode, _id: { $ne: versionId } })
    .sort({ loadedAt: -1 });
  const [oldActive, ...surplus] = oldActives;
  if (oldActive) {
    await GtfsVersion.updateOne({ _id: oldActive._id }, {
      $set: { status: 'previous', previousSince: now, lastMatchAt: null },
    });
    console.log(`[gtfs-static] ${mode} version ${oldActive._id} demoted to previous`);
  }
  for (const v of surplus) {
    await GtfsVersion.updateOne({ _id: v._id }, { $set: { status: 'stale' } });
    console.log(`[gtfs-static] ${mode} version ${v._id} was also active — marked stale`);
  }
  return { demotedId: oldActive ? oldActive._id : null };
}

/**
 * Activate the mode's pending version if its activateAt has been reached.
 * Idempotent: the status flip is a conditional update, so concurrent callers can't both swap.
 *
 * @param {string} mode
 * @param {object} opts
 * @param {Date} opts.now  injected clock
 * @returns {Promise<{activated: boolean, versionId?: string}>}
 */
async function activatePendingIfDue(mode, { now }) {
  const claimed = await GtfsVersion.findOneAndUpdate(
    { mode, status: 'pending', activateAt: { $lte: now } },
    { $set: { status: 'active', activateAt: null } },
    { sort: { loadedAt: -1 }, new: false },  // pre-update doc: keeps activateAt for the log line
  ).lean();
  if (!claimed) return { activated: false };

  const { demotedId } = await activateVersion(claimed._id, mode, now, { alreadyActive: true });
  console.log(
    `[gtfs-static] ${mode} pending version ${claimed._id} activated ` +
    `(activateAt=${claimed.activateAt?.toISOString()}, now=${now.toISOString()}), ` +
    `${demotedId ? `${demotedId} demoted to previous` : 'no prior active version'}`
  );
  return { activated: true, versionId: claimed._id.toString() };
}

/** Insert docs in batches of BATCH_SIZE. */
async function batchInsert(Model, docs) {
  for (let i = 0; i < docs.length; i += BATCH_SIZE) {
    await Model.insertMany(docs.slice(i, i + BATCH_SIZE), { ordered: false });
  }
}

/**
 * Parse all rows from a file entry in an unzipper directory.
 *
 * @param {object} fileEntry  from unzipper.Open.buffer() dir.files
 * @returns {Promise<object[]>}
 */
function parseFile(fileEntry) {
  return new Promise((resolve, reject) => {
    const rows = [];
    fileEntry.stream()
      .pipe(csvParse({ columns: true, skip_empty_lines: true, trim: true }))
      .on('data', r => rows.push(r))
      .on('end', () => resolve(rows))
      .on('error', reject);
  });
}

/**
 * Delete previous-status versions that are no longer needed (scoped by mode):
 *   - Any version older than 36 hours
 *   - Any version older than 1 hour that has never matched a live trip (lastMatchAt === null)
 *   - Surplus versions beyond the newest one (keeps at most 1 previous)
 *   - Every 'stale' version (an extra active left behind by an earlier swap)
 *
 * @param {string} [mode='rail']
 */
async function cleanupPreviousVersions(mode = 'rail') {
  const staleVersions = await GtfsVersion.find({ status: 'stale', mode });
  for (const v of staleVersions) {
    console.log(`[gtfs-static] Cleaning up stale ${mode} version ${v._id}`);
    await deleteVersionData(v._id);
    await GtfsVersion.deleteOne({ _id: v._id });
  }

  const prevVersions = await GtfsVersion.find({ status: 'previous', mode }).sort({ previousSince: -1 });
  if (!prevVersions.length) return;

  const now = Date.now();
  const h36 = 36 * 60 * 60 * 1000;
  const h1  =  1 * 60 * 60 * 1000;

  // Keep at most 1 previous version (newest by previousSince); delete extras first
  for (let i = 1; i < prevVersions.length; i++) {
    const v = prevVersions[i];
    console.log(`[gtfs-static] Cleaning up surplus previous ${mode} version ${v._id}`);
    await deleteVersionData(v._id);
    await GtfsVersion.deleteOne({ _id: v._id });
  }

  // Check the remaining single previous version for time-based cleanup
  const v = prevVersions[0];
  const sinceMs = now - (v.previousSince?.getTime() ?? now);
  const neverMatched = v.lastMatchAt === null;

  if (sinceMs > h36) {
    console.log(`[gtfs-static] Cleaning up previous ${mode} version ${v._id} (age=${Math.round(sinceMs / 3600000)}h > 36h)`);
    await deleteVersionData(v._id);
    await GtfsVersion.deleteOne({ _id: v._id });
  } else if (sinceMs > h1 && neverMatched) {
    console.log(`[gtfs-static] Cleaning up previous ${mode} version ${v._id} (age=${Math.round(sinceMs / 3600000)}h, never matched)`);
    await deleteVersionData(v._id);
    await GtfsVersion.deleteOne({ _id: v._id });
  }
}

/**
 * Main entry point: download WMATA GTFS static, load into MongoDB.
 * Performs a versioned swap so readers always see consistent data.
 * Safe to call on startup and daily — skips if feed hash is unchanged.
 *
 * Every call (except one rejected by the in-progress guard) is recorded as a GtfsLoadAttempt,
 * and is bounded by GTFS_LOAD_TIMEOUT_MIN: on timeout the load is aborted, the attempt is
 * marked failed, the partial version is discarded and the active version stays in place.
 *
 * @param {object} [opts]
 * @param {string} [opts.mode]        'rail' (default) or 'bus'
 * @param {string} [opts.trigger]     'startup'|'cron'|'catchup'|'manual'|'force-env' (attempt log)
 * @param {string} [opts.apiKey]      WMATA API key (defaults to process.env.WMATA_API_KEY)
 * @param {Buffer} [opts.zipBuffer]   pre-loaded zip bytes (for testing)
 * @param {boolean} [opts.force]      bypass hash-based skip; always reload
 * @param {number}  [opts.minStations] minimum station codes for validation (rail default 95)
 * @param {number}  [opts.minStopTimeCount] explicit stop_times minimum (overrides the relative rule)
 * @param {number}  [opts.minStopTimeFloor] stop_times floor when no active version exists
 * @param {number}  [opts.timeoutMs]  load timeout (default GTFS_LOAD_TIMEOUT_MIN, 20 min)
 * @param {number[]} [opts.retryDelaysMs] download retry backoff (default [5000, 20000])
 * @param {Function} [opts.onStep]    test hook: awaited at each step with (step, signal)
 * @param {Date}    [opts.now]        injected clock (defaults to the current time)
 * @returns {Promise<{skipped?: boolean, newVersionId?: string, pendingVersionId?: string, activateAt?: Date}>}
 * @throws {Error} code 'LOAD_IN_PROGRESS' if a load for the same mode is already running;
 *                 code 'LOAD_TIMEOUT' if the load exceeded its timeout
 */
function loadGtfsStatic(opts = {}) {
  const mode = opts.mode || 'rail';
  if (loadsInFlight.has(mode)) {
    const err = new Error(`[gtfs-static] A ${mode} load is already in progress`);
    err.code = 'LOAD_IN_PROGRESS';
    return Promise.reject(err);
  }
  const run = runRecordedLoad({ ...opts, mode }).finally(() => loadsInFlight.delete(mode));
  loadsInFlight.set(mode, run);
  return run;
}

/**
 * Modes with a load running in this process. Two concurrent loads of one mode would each
 * create a version, and the loser's cleanup/activation would interleave with the winner's
 * (seen 2026-12-21: two overlapping bus reloads left two 'previous' versions).
 */
const loadsInFlight = new Map();

/** True while a load for `mode` is running in this process (reload endpoint returns 409). */
function isLoadInProgress(mode = 'rail') {
  return loadsInFlight.has(mode);
}

const DEFAULT_LOAD_TIMEOUT_MIN = 20;

/** GTFS_LOAD_TIMEOUT_MIN (positive number, minutes) → ms; invalid/missing → 20 min. */
function getLoadTimeoutMs(env = process.env) {
  const n = parseFloat(env.GTFS_LOAD_TIMEOUT_MIN);
  return (Number.isFinite(n) && n > 0 ? n : DEFAULT_LOAD_TIMEOUT_MIN) * 60000;
}

/** Wraps one load with its attempt record and timeout. The in-flight guard is held by the caller. */
async function runRecordedLoad(opts) {
  const mode = opts.mode;
  const startedAt = opts.now ?? new Date();
  const wallStart = Date.now();
  const progress = { step: 'starting', counts: {}, versionId: null, feedDate: null, feedEndDate: null, feedVersion: null, peakRssMB: null };
  const attemptId = await startAttempt({ mode, trigger: opts.trigger ?? 'manual', startedAt });
  const finishedAt = () => new Date(startedAt.getTime() + (Date.now() - wallStart));

  const timeoutMs = opts.timeoutMs ?? getLoadTimeoutMs();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(`load timed out after ${formatMinutes(timeoutMs)}`);
    err.code = 'LOAD_TIMEOUT';
    console.error(`[gtfs-static] ${mode} load timed out after ${formatMinutes(timeoutMs)} at step "${progress.step}" — aborting`);
    controller.abort(err);
  }, timeoutMs);
  timer.unref?.();

  try {
    // Resolves or rejects only once the aborted work has actually stopped, so the in-flight
    // guard (released by the caller) can't let a retry overlap it.
    const result = await loadGtfsStaticUnguarded({ ...opts, signal: controller.signal, progress });
    const outcome = result.skipped ? 'skipped-same-hash' : result.pendingVersionId ? 'pending' : 'activated';
    await finishAttempt(attemptId, { outcome, finishedAt: finishedAt(), startedAt, progress });
    return result;
  } catch (err) {
    const reason = timedOut
      ? `timeout after ${formatMinutes(timeoutMs)} (at ${progress.step})`
      : String(err.message || err).replace(/^\[gtfs-static\]\s*/, '');
    // Timed out: drop the partial version now. Other failures keep the existing behaviour —
    // the version stays 'loading' and the next load's orphan sweep removes it.
    if (timedOut && progress.versionId) await discardFailedVersion(progress.versionId, mode);
    await finishAttempt(attemptId, { outcome: 'failed', reason, finishedAt: finishedAt(), startedAt, progress });
    if (timedOut && err.code !== 'LOAD_TIMEOUT') {
      const e = new Error(`[gtfs-static] ${mode} load ${reason}`);
      e.code = 'LOAD_TIMEOUT';
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const formatMinutes = ms => (ms >= 60000 ? `${+(ms / 60000).toFixed(1)} min` : `${+(ms / 1000).toFixed(2)} s`);

/**
 * A failed load's version never activated (activation is the last step). Mark it stale and
 * drop its rows now instead of leaving ~500k stop_times until the next load's orphan sweep.
 */
async function discardFailedVersion(versionId, mode) {
  try {
    const res = await GtfsVersion.updateOne({ _id: versionId, status: 'loading' }, { $set: { status: 'stale' } });
    if (res.modifiedCount) {
      await deleteVersionData(versionId);
      await GtfsVersion.deleteOne({ _id: versionId, status: 'stale' });
      console.log(`[gtfs-static] Discarded partial ${mode} version ${versionId}`);
    }
  } catch (err) {
    console.error(`[gtfs-static] could not discard partial ${mode} version ${versionId}: ${err.message}`);
  }
}

/** Throws the abort reason if the load was aborted (timeout). */
function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
}

/** setTimeout as a promise that rejects early when the signal aborts. */
function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Transient network failures worth retrying (no HTTP response). */
const RETRYABLE_NET_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE']);

/** 429 (WMATA burst rate limit), 5xx, or a known transient network error. */
const RETRYABLE = err => {
  const status = err.response?.status;
  if (status === 429 || (status >= 500 && status < 600)) return true;
  return !err.response && RETRYABLE_NET_CODES.has(err.code);
};

/**
 * Stream the feed zip to a temp file, hashing as it arrives (no full copy in memory).
 * Retries 429 / 5xx / network errors with backoff (WMATA rate-limits bursts).
 *
 * @returns {Promise<{ path: string, hash: string, bytes: number }>}
 */
async function downloadZip({ url, apiKey, mode, signal, retryDelaysMs = [5000, 20000] }) {
  const tmpPath = path.join(os.tmpdir(), `gtfs-${mode}-${process.pid}-${Date.now()}.zip`);
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(signal);
    try {
      const resp = await axios.get(url, {
        headers: { api_key: apiKey },
        responseType: 'stream',
        timeout: 60000,
        signal,
      });
      const hash = crypto.createHash('sha256');
      let bytes = 0;
      resp.data.on('data', chunk => { hash.update(chunk); bytes += chunk.length; });
      await pipeline(resp.data, fs.createWriteStream(tmpPath), { signal });
      return { path: tmpPath, hash: hash.digest('hex'), bytes };
    } catch (err) {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
      if (signal?.aborted) throw signal.reason;
      const delay = retryDelaysMs[attempt];
      if (delay == null || !RETRYABLE(err)) throw err;
      const status = err.response?.status ?? err.code ?? 'network error';
      console.warn(`[gtfs-static] ${mode} download failed (${status}) — retry ${attempt + 1}/${retryDelaysMs.length} in ${delay / 1000}s`);
      await abortableDelay(delay, signal);
    }
  }
}

async function loadGtfsStaticUnguarded(opts = {}) {
  const now    = opts.now ?? new Date();
  const mode   = opts.mode || 'rail';
  const apiKey = opts.apiKey || process.env.WMATA_API_KEY;
  const feedUrl = FEED_URLS[mode];
  const signal = opts.signal ?? null;
  const progress = opts.progress ?? { counts: {} };

  /** Record the step, stop if aborted, and run the test hook. */
  const step = async name => {
    progress.step = name;
    throwIfAborted(signal);
    if (opts.onStep) await opts.onStep(name, signal);
    throwIfAborted(signal);
  };

  // --- Step 1: Get zip bytes (streamed to a temp file) ---
  await step('download');
  let feedHash;
  let zipPath = null;
  if (opts.zipBuffer) {
    feedHash = crypto.createHash('sha256').update(opts.zipBuffer).digest('hex');
  } else {
    console.log(`[gtfs-static] Downloading ${mode}-gtfs-static.zip…`);
    const dl = await downloadZip({ url: feedUrl, apiKey, mode, signal, retryDelaysMs: opts.retryDelaysMs });
    zipPath = dl.path;
    feedHash = dl.hash;
    console.log(`[gtfs-static] Downloaded ${(dl.bytes / 1024 / 1024).toFixed(1)} MB`);
  }

  const rss = startRssSampler();
  try {
    // --- Step 2: Hash check (skip if unchanged, unless force=true) ---
    await step('hash-check');
    if (!opts.force) {
      const existing = await GtfsVersion.findOne({ feedHash, status: { $in: ['active', 'pending'] }, mode });
      if (existing) {
        console.log(`[gtfs-static] ${mode} feed unchanged (matches ${existing.status} version ${existing._id}) — skipping reload`);
        // Record the check so startup doesn't re-download an unchanged feed on every restart
        await GtfsVersion.updateMany({ mode, status: 'active' }, { $set: { lastCheckedAt: now } });
        progress.feedDate = existing.feedDate;
        progress.feedEndDate = existing.feedEndDate ?? existing.meta?.serviceDateRange?.end ?? null;
        progress.feedVersion = existing.meta?.feedVersion ?? null;
        return { skipped: true };
      }
    }

    // Clean up expired previous versions before starting a new load
    await step('cleanup');
    await cleanupPreviousVersions(mode);

    // Clean up any orphaned 'loading' versions from previous crashed runs
    const orphans = await GtfsVersion.find({ status: 'loading', mode });
    for (const orphan of orphans) {
      console.log(`[gtfs-static] Cleaning up orphaned loading ${mode} version ${orphan._id}`);
      await deleteVersionData(orphan._id);
      await GtfsVersion.deleteOne({ _id: orphan._id });
    }

    // --- Step 3: Insert new version doc ---
    await step('open-zip');
    const loadStartMs = Date.now();
    const dir = zipPath ? await unzipper.Open.file(zipPath) : await unzipper.Open.buffer(opts.zipBuffer);
    const feedInfoFile = dir.files.find(f => f.path === 'feed_info.txt');
    let feedDate = '';
    let feedEndDate = '';
    let feedVersionStr = '';
    let agencyTz = 'America/New_York';
    if (feedInfoFile) {
      const [info] = await parseFile(feedInfoFile);
      feedDate = info?.feed_start_date || '';
      feedEndDate = info?.feed_end_date || '';
      feedVersionStr = info?.feed_version || '';
    }
    const agencyFile = dir.files.find(f => f.path === 'agency.txt');
    if (agencyFile) {
      const [agency] = await parseFile(agencyFile);
      agencyTz = agency?.agency_timezone || 'America/New_York';
    }
    Object.assign(progress, { feedDate, feedEndDate, feedVersion: feedVersionStr });

    const versionDoc = await GtfsVersion.create({
      feedHash, feedDate, feedEndDate: feedEndDate || null, agencyTz, mode, status: 'loading', loadedAt: new Date(),
    });
    const versionId = versionDoc._id;
    progress.versionId = versionId;
    console.log(`[gtfs-static] New ${mode} version ${versionId} (feedDate=${feedDate}, feedEndDate=${feedEndDate || '—'})`);

    try {
      // --- Step 4: Parse and insert each file (streamed, batched) ---
      const c = progress.counts;
      await step('routes');         c.routes = await loadRoutes(dir, versionId, mode);
      await step('stops');          c.stops = await loadStops(dir, versionId, mode, signal);
      await step('calendar');       c.calendar = await loadCalendar(dir, versionId, mode);
      await step('calendar_dates'); c.calendarDates = await loadCalendarDates(dir, versionId, signal);
      await step('trips');
      const { count: tripCount, tripRoutes } = await loadTrips(dir, versionId, signal);
      c.trips = tripCount;
      await step('stop_times');
      c.stopTimes = mode === 'bus'
        ? await loadBusStopTimes(dir, versionId, tripRoutes, signal)
        : await loadStopTimes(dir, versionId, signal);

      // --- Step 5: Validate and compute meta (before activation) ---
      await step('validate');
      const { startsInFuture } = await validateBeforeActivation(versionId, {
        mode,
        minStations:      opts.minStations,
        minRoutes:        opts.minRoutes,
        minStopTimeCount: opts.minStopTimeCount,
        minStopTimeFloor: opts.minStopTimeFloor,
        feedDate,
        feedEndDate,
        now,
      });
      await step('meta');
      await computeAndStoreMeta(versionId, feedVersionStr, mode);

      const durationSec = ((Date.now() - loadStartMs) / 1000).toFixed(1);
      const { peakMB, baselineMB } = rss.stop();
      progress.peakRssMB = peakMB;
      console.log(`[gtfs-static] ${mode} load complete in ${durationSec}s, peak RSS ${peakMB} MB (baseline ${baselineMB} MB)`);

      // Last abort check: nothing after this point may be skipped half-way, and a timed-out
      // load must never activate.
      await step('activate');

      // --- Step 6 (future-dated bus feed): keep as pending until feed_start_date 00:00 ET ---
      if (startsInFuture) {
        const activateAt = computeActivateAt(feedDate);
        await GtfsVersion.updateOne({ _id: versionId }, { $set: { status: 'pending', activateAt } });
        console.log(`[gtfs-static] ${mode} version ${versionId} is pending (feedDate=${feedDate}, activateAt=${activateAt.toISOString()})`);

        // At most one pending per mode — drop older ones only now that the new one validated
        const stalePending = await GtfsVersion.find({ status: 'pending', mode, _id: { $ne: versionId } });
        for (const old of stalePending) {
          console.log(`[gtfs-static] Replacing older pending ${mode} version ${old._id} (feedDate=${old.feedDate})`);
          await deleteVersionData(old._id);
          await GtfsVersion.deleteOne({ _id: old._id });
        }
        progress.step = 'done';
        return { pendingVersionId: versionId.toString(), activateAt };
      }

      // --- Step 6: Activate new version, demote old active to previous ---
      await activateVersion(versionId, mode, now);
      progress.step = 'done';
      return { newVersionId: versionId.toString() };
    } catch (err) {
      // Leave as 'loading' (the caller discards it on timeout, else the next load's sweep does)
      console.error(`[gtfs-static] ${mode} load failed at step "${progress.step}":`, err.message);
      throw err;
    }
  } finally {
    const { peakMB } = rss.stop();
    progress.peakRssMB ??= peakMB;
    if (zipPath) await fs.promises.rm(zipPath, { force: true }).catch(() => {});
  }
}

/**
 * Track peak RSS while a load runs (sampled every 250 ms; a single end-of-load reading
 * misses the peak). stop() is idempotent and returns MB figures.
 */
function startRssSampler(intervalMs = 250) {
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const sample = () => { peak = Math.max(peak, process.memoryUsage().rss); };
  const timer = setInterval(sample, intervalMs);
  timer.unref?.();
  let stopped = false;
  return {
    stop() {
      if (!stopped) { stopped = true; clearInterval(timer); sample(); }
      return { peakMB: Math.round(peak / 1048576), baselineMB: Math.round(baseline / 1048576) };
    },
  };
}

async function loadRoutes(dir, versionId, mode = 'rail') {
  const file = dir.files.find(f => f.path === 'routes.txt');
  if (!file) return 0;
  const rows = await parseFile(file);  // ~130 rows — buffering is fine
  const docs = rows.map(r => ({
    version: versionId,
    routeId: r.route_id,
    // For bus: lineCode = route_id (= route_short_name, e.g. "A11"); for rail: mapped via ROUTE_TO_LINE
    lineCode: mode === 'bus' ? r.route_id : (ROUTE_TO_LINE[r.route_id] || r.route_id),
    longName: r.route_long_name || '',
  }));
  await batchInsert(GtfsRoute, docs);
  console.log(`[gtfs-static] Inserted ${docs.length} ${mode} routes`);
  return docs.length;
}

async function loadStops(dir, versionId, mode = 'rail', signal = null) {
  const file = dir.files.find(f => f.path === 'stops.txt');
  if (!file) return 0;
  const count = await streamInsertCsv(file, GtfsStop, r => ({
    version: versionId,
    stopId: r.stop_id,
    stopName: r.stop_name || '',
    lat: parseFloat(r.stop_lat) || 0,
    lon: parseFloat(r.stop_lon) || 0,
    locationType: parseInt(r.location_type, 10) || 0,
    parentStation: r.parent_station || '',
    // For bus: wmataCode from stop_code field; for rail: derived from stop_id pattern
    wmataCode: mode === 'bus' ? (r.stop_code || '') : deriveWmataCode(r.stop_id),
  }), { signal });
  console.log(`[gtfs-static] Inserted ${count} ${mode} stops`);
  return count;
}

/**
 * calendar.txt → GtfsCalendar (weekly pattern + date range). Optional per the GTFS spec:
 * WMATA rail has none (service comes from calendar_dates alone); bus defines base service here.
 */
async function loadCalendar(dir, versionId, mode = 'rail') {
  const file = dir.files.find(f => f.path === 'calendar.txt');
  if (!file) {
    console.log(`[gtfs-static] ${mode} calendar.txt not present — service from calendar_dates only`);
    return 0;
  }
  const rows = await parseFile(file);  // tens of rows — buffering is fine
  const flag = v => (v === '1' ? 1 : 0);
  const docs = rows.map(r => ({
    version: versionId,
    serviceId: r.service_id,
    mon: flag(r.monday), tue: flag(r.tuesday), wed: flag(r.wednesday), thu: flag(r.thursday),
    fri: flag(r.friday), sat: flag(r.saturday), sun: flag(r.sunday),
    startDate: r.start_date,
    endDate: r.end_date,
  }));
  await batchInsert(GtfsCalendar, docs);
  console.log(`[gtfs-static] Inserted ${docs.length} ${mode} calendar rows`);
  return docs.length;
}

async function loadCalendarDates(dir, versionId, signal = null) {
  const file = dir.files.find(f => f.path === 'calendar_dates.txt');
  if (!file) return 0;
  const count = await streamInsertCsv(file, GtfsCalendarDate, r => ({
    version: versionId,
    serviceId: r.service_id,
    date: r.date,
    exceptionType: parseInt(r.exception_type, 10),
  }), { signal });
  console.log(`[gtfs-static] Inserted ${count} calendar_dates`);
  return count;
}

/** @returns {Promise<{ count: number, tripRoutes: Map<string,string> }>} tripId → routeId for cross-checks */
async function loadTrips(dir, versionId, signal = null) {
  const tripRoutes = new Map();
  const file = dir.files.find(f => f.path === 'trips.txt');
  if (!file) return { count: 0, tripRoutes };
  const count = await streamInsertCsv(file, GtfsTrip, r => ({
    version: versionId,
    tripId: r.trip_id,
    routeId: r.route_id,
    serviceId: r.service_id,
    directionId: parseInt(r.direction_id, 10) || 0,
    tripHeadsign: r.trip_headsign || '',
    shapeId: r.shape_id || '',
  }), { signal, onRow: r => tripRoutes.set(r.trip_id, r.route_id) });
  console.log(`[gtfs-static] Inserted ${count} trips`);
  return { count, tripRoutes };
}

async function loadStopTimes(dir, versionId, signal = null) {
  const file = dir.files.find(f => f.path === 'stop_times.txt');
  if (!file) return 0;
  return streamInsertStopTimes(file, versionId, 'stop_times.txt', { signal });
}

/**
 * A stop_times row is a timepoint unless it says otherwise: GTFS treats an empty/missing
 * `timepoint` as exact. WMATA always fills it with 0 or 1.
 */
const isTimepointRow = row => row.timepoint !== '0';

/**
 * Load bus stop times: stop_times.txt filtered to timepoints is the primary source (complete).
 * WMATA's pre-filtered timepoint_times.txt has been missing rows (747 first-stop rows on D20 in
 * the 2026-12-17 feed), so it is only a logged cross-check. Falls back to it if stop_times.txt
 * is absent.
 *
 * @param {object} dir         unzipper directory
 * @param {*}      versionId
 * @param {Map<string,string>} [tripRoutes]  tripId → routeId, for the per-route cross-check
 * @param {AbortSignal|null} [signal]
 */
async function loadBusStopTimes(dir, versionId, tripRoutes = new Map(), signal = null) {
  const timepointFile = dir.files.find(f => f.path === 'timepoint_times.txt');
  const stopTimesFile = dir.files.find(f => f.path === 'stop_times.txt');

  if (!stopTimesFile) {
    if (!timepointFile) {
      console.warn('[gtfs-static] neither stop_times.txt nor timepoint_times.txt found');
      return 0;
    }
    console.warn('[gtfs-static] stop_times.txt not found — loading timepoint_times.txt (may be incomplete)');
    return streamInsertStopTimes(timepointFile, versionId, 'timepoint_times.txt', { signal });
  }

  const primaryByTrip = new Map();
  const count = await streamInsertStopTimes(stopTimesFile, versionId, 'stop_times.txt (timepoint filter)', {
    filter: isTimepointRow,
    onRow: row => primaryByTrip.set(row.trip_id, (primaryByTrip.get(row.trip_id) ?? 0) + 1),
    signal,
  });

  if (timepointFile) {
    try {
      const t0 = Date.now();
      const crossByTrip = await countRowsByTrip(timepointFile, signal);
      console.log(`[gtfs-static] ${describeTimepointCrossCheck(primaryByTrip, crossByTrip, tripRoutes)} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      console.warn('[gtfs-static] timepoint_times.txt cross-check skipped:', err.message);
    }
  }
  return count;
}

/**
 * Summarize stop_times.txt (timepoint filter) vs timepoint_times.txt row counts, overall and by
 * route. Pure — exported for tests.
 *
 * @param {Map<string,number>} primaryByTrip  tripId → rows loaded from stop_times.txt
 * @param {Map<string,number>} crossByTrip    tripId → rows in timepoint_times.txt
 * @param {Map<string,string>} tripRoutes     tripId → routeId
 * @param {number} [maxRoutes=10]
 * @returns {string}
 */
function describeTimepointCrossCheck(primaryByTrip, crossByTrip, tripRoutes, maxRoutes = 10) {
  const sum = m => [...m.values()].reduce((a, n) => a + n, 0);
  const primary = sum(primaryByTrip);
  const cross = sum(crossByTrip);
  const byRoute = new Map();
  for (const tripId of new Set([...primaryByTrip.keys(), ...crossByTrip.keys()])) {
    const d = (primaryByTrip.get(tripId) ?? 0) - (crossByTrip.get(tripId) ?? 0);
    if (d === 0) continue;
    const route = tripRoutes.get(tripId) ?? '?';
    byRoute.set(route, (byRoute.get(route) ?? 0) + d);
  }
  const sign = n => (n > 0 ? `+${n}` : `${n}`);
  const delta = primary - cross;
  let line = `timepoint cross-check: stop_times.txt ${primary}, timepoint_times.txt ${cross}, `
    + (delta === 0 && byRoute.size === 0 ? 'match' : `delta ${sign(delta)}`);
  if (byRoute.size) {
    const routes = [...byRoute].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]) || a[0].localeCompare(b[0]));
    const shown = routes.slice(0, maxRoutes).map(([r, d]) => `${r} ${sign(d)}`).join(', ');
    line += `; routes differing (${routes.length}): ${shown}${routes.length > maxRoutes ? ', …' : ''}`;
  }
  return line;
}

/**
 * Stream-parse a CSV zip entry and batch-insert mapped rows (BATCH_SIZE per insertMany),
 * pausing the parser while a batch is written so memory stays flat on large files.
 * Aborting `signal` destroys the stream and rejects with the abort reason.
 *
 * @param {object} file   unzipper file entry
 * @param {import('mongoose').Model} Model
 * @param {(row: object) => object} mapRow
 * @param {{ filter?: Function, onRow?: Function, signal?: AbortSignal|null }} [opts]
 *        filter: rows failing it are skipped; onRow: called for each inserted row (raw CSV row)
 * @returns {Promise<number>} rows inserted
 */
function streamInsertCsv(file, Model, mapRow, { filter = null, onRow = null, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const batch = [];
    let pendingFlush = Promise.resolve();
    let count = 0;
    let settled = false;
    const source = file.stream();
    const parser = csvParse({ columns: true, skip_empty_lines: true, trim: true });

    const fail = err => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      source.unpipe?.(parser);
      source.destroy?.();
      parser.destroy();
      reject(err);
    };
    const onAbort = () => fail(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });

    parser.on('data', row => {
      if (filter && !filter(row)) return;
      if (onRow) onRow(row);
      batch.push(mapRow(row));
      count++;
      if (batch.length >= BATCH_SIZE) {
        parser.pause();
        const toInsert = batch.splice(0);
        pendingFlush = pendingFlush
          .then(() => Model.insertMany(toInsert, { ordered: false }))
          .then(() => { if (!settled) parser.resume(); })
          .catch(fail);
      }
    });

    parser.on('end', () => {
      pendingFlush
        .then(() => (batch.length > 0 && !settled ? Model.insertMany(batch, { ordered: false }) : null))
        .then(() => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve(count);
        })
        .catch(fail);
    });

    parser.on('error', fail);
    source.on('error', fail);
    source.pipe(parser);
  });
}

/**
 * Stream-insert a stop_times-like CSV (stop_times.txt and timepoint_times.txt share columns).
 *
 * @param {object} file   unzipper file entry
 * @param {*}      versionId
 * @param {string} label  display name for logging
 * @param {{ filter?: Function, onRow?: Function, signal?: AbortSignal|null }} [opts]
 * @returns {Promise<number>} rows inserted
 */
async function streamInsertStopTimes(file, versionId, label, opts = {}) {
  const count = await streamInsertCsv(file, GtfsStopTime, row => ({
    version: versionId,
    tripId: row.trip_id,
    stopId: row.stop_id,
    stopSequence: parseInt(row.stop_sequence, 10),
    arrivalSec: parseGtfsTime(row.arrival_time),
    departureSec: parseGtfsTime(row.departure_time),
  }), opts);
  console.log(`[gtfs-static] Inserted ${count} stop_times (from ${label})`);
  return count;
}

/**
 * Count rows per trip_id in a stop_times-like CSV file entry. Streams; inserts nothing —
 * used for cross-checking feed consistency.
 *
 * @param {object} fileEntry  unzipper file entry
 * @param {AbortSignal|null} [signal]
 * @returns {Promise<Map<string, number>>}
 */
function countRowsByTrip(fileEntry, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const counts = new Map();
    const source = fileEntry.stream();
    const parser = csvParse({ columns: true, skip_empty_lines: true, trim: true });
    const onAbort = () => { source.destroy?.(); parser.destroy(); reject(signal.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = fn => arg => { signal?.removeEventListener('abort', onAbort); fn(arg); };
    parser.on('data', row => counts.set(row.trip_id, (counts.get(row.trip_id) ?? 0) + 1));
    parser.on('end', done(() => resolve(counts)));
    parser.on('error', done(reject));
    source.pipe(parser);
  });
}

/** Compute feed summary stats and persist them to the GtfsVersion meta subdoc. */
async function computeAndStoreMeta(versionId, feedVersionStr, mode = 'rail') {
  const queries = [
    GtfsRoute.countDocuments({ version: versionId }),
    GtfsStopTime.countDocuments({ version: versionId }),
    // calendar.txt ∪ calendar_dates additions — same source as validation and service lookups
    getServiceSummary(versionId),
  ];

  // Rail-only: count distinct mapped station codes
  if (mode === 'rail') {
    queries.push(GtfsStop.distinct('wmataCode', { version: versionId, locationType: 1, wmataCode: { $ne: '' } }));
  }

  const results = await Promise.all(queries);
  const [routeCount, stopTimeCount, { serviceIds, start, end }] = results;
  const stationCodes = mode === 'rail' ? results[3] : [];

  const dateRange = { start, end };

  await GtfsVersion.updateOne({ _id: versionId }, {
    $set: {
      'meta.computedAt':             new Date(),
      'meta.feedVersion':            feedVersionStr || '',
      'meta.routeCount':             routeCount,
      'meta.stopTimeCount':          stopTimeCount,
      'meta.frequencyCount':         0,
      'meta.serviceIdCount':         serviceIds.length,
      'meta.stationsMappedCount':    stationCodes.length,
      'meta.serviceDateRange.start': dateRange.start,
      'meta.serviceDateRange.end':   dateRange.end,
    },
  });
  console.log(`[gtfs-static] Meta computed: ${routeCount} routes, ${stopTimeCount} stop_times, ${serviceIds.length} serviceIds`);
}

/** Delete all GTFS data for a version (largest collection first). */
async function deleteVersionData(versionId) {
  await GtfsStopTime.deleteMany({ version: versionId });
  await GtfsTrip.deleteMany({ version: versionId });
  await GtfsStop.deleteMany({ version: versionId });
  await GtfsCalendarDate.deleteMany({ version: versionId });
  await GtfsCalendar.deleteMany({ version: versionId });
  await GtfsRoute.deleteMany({ version: versionId });
}

module.exports = {
  loadGtfsStatic,
  isLoadInProgress,
  deriveWmataCode,
  ROUTE_TO_LINE,
  computeAndStoreMeta,
  cleanupPreviousVersions,
  activatePendingIfDue,
  getBusMinStopTimes,
  resolveMinStopTimes,
  describeTimepointCrossCheck,
  computeActivateAt,
  deleteVersionData,
  getLoadTimeoutMs,
  streamInsertCsv,
  STOP_TIMES_MIN_RATIO,
  STOP_TIMES_FLOOR,
};
