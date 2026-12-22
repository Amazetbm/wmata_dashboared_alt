'use strict';
const { severityRank } = require('./config');

const DEFAULT_OPEN_AFTER    = 2;
const DEFAULT_RESOLVE_AFTER = 3;

function defaultDedupeKey(f) {
  return `${f.type}:${f.scope?.kind}:${f.scope?.id}`;
}

/**
 * Alert engine. Rules are modules of the form
 *   { id, evaluate: (context) => findings[], openAfter?, resolveAfter?, requires?, batchKey? }
 * where each finding is { dedupeKey?, type, mode, scope, severity, title, message, details }.
 *
 * Hysteresis counters live in memory; open alerts live in Mongo and are re-read
 * every evaluation, so a restart never reopens a duplicate (the partial unique
 * index on dedupeKey is the backstop).
 *
 * @param {{ rules: object[], Alert: import('mongoose').Model, notifier?: { notify: Function }, logger?: Console }} deps
 */
function createEngine({ rules, Alert, notifier = null, logger = console }) {
  /** dedupeKey → { ruleId, seen, clear } */
  const state = new Map();
  const rulesById = new Map(rules.map(r => [r.id, r]));
  let running = false;

  const openAfterOf    = rule => rule.openAfter    ?? DEFAULT_OPEN_AFTER;
  const resolveAfterOf = rule => rule.resolveAfter ?? DEFAULT_RESOLVE_AFTER;

  function safeNotify(event, alert, rule) {
    if (!notifier) return;
    try {
      const p = notifier.notify(event, alert, rule);
      if (p && typeof p.catch === 'function') {
        p.catch(err => logger.error(`[alerts] notify ${event} failed: ${err.message}`));
      }
    } catch (err) {
      logger.error(`[alerts] notify ${event} failed: ${err.message}`);
    }
  }

  async function updateOpen(rule, existing, finding, now, openByKey) {
    const severity = finding.severity;
    const peakSeverity = severityRank(severity) > severityRank(existing.peakSeverity ?? existing.severity)
      ? severity
      : (existing.peakSeverity ?? existing.severity);

    const updated = await Alert.findOneAndUpdate(
      { _id: existing._id, status: 'open' },
      {
        $set: {
          lastSeenAt: now,
          severity,
          peakSeverity,
          title:   finding.title,
          message: finding.message ?? '',
          details: finding.details ?? {},
        },
        $inc: { count: 1 },
      },
      { new: true },
    ).lean();
    if (!updated) return;
    openByKey.set(updated.dedupeKey, updated);

    if (severityRank(severity) > severityRank(existing.severity)) {
      safeNotify('escalate', updated, rule);
    }
  }

  async function openAlert(rule, key, finding, st, now, openByKey) {
    let created;
    try {
      created = (await Alert.create({
        type:  finding.type,
        mode:  finding.mode,
        scope: finding.scope,
        severity:     finding.severity,
        peakSeverity: finding.severity,
        status: 'open',
        title:   finding.title,
        message: finding.message ?? '',
        details: finding.details ?? {},
        ruleId:  rule.id,
        firstSeenAt: now,
        lastSeenAt:  now,
        resolvedAt:  null,
        count: st.seen,
        dedupeKey: key,
      })).toObject();
    } catch (err) {
      if (err.code !== 11000) throw err;
      // Another writer (or a pre-restart engine) already holds the open alert — update it instead.
      const existing = await Alert.findOne({ dedupeKey: key, status: 'open' }).lean();
      if (existing) await updateOpen(rule, existing, finding, now, openByKey);
      return;
    }
    openByKey.set(key, created);
    safeNotify('open', created, rule);
  }

  async function resolveAlert(rule, existing, now, openByKey) {
    const updated = await Alert.findOneAndUpdate(
      { _id: existing._id, status: 'open' },
      { $set: { status: 'resolved', resolvedAt: now } },
      { new: true },
    ).lean();
    openByKey.delete(existing.dedupeKey);
    if (updated) safeNotify('resolve', updated, rule);
  }

  async function applyRule(rule, findings, openByKey, now) {
    const seenKeys = new Set();

    for (const finding of findings) {
      const key = finding.dedupeKey || defaultDedupeKey(finding);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const st = state.get(key) ?? { ruleId: rule.id, seen: 0, clear: 0 };
      st.seen += 1;
      st.clear = 0;
      state.set(key, st);

      const existing = openByKey.get(key);
      if (existing) {
        await updateOpen(rule, existing, finding, now, openByKey);
      } else if (st.seen >= openAfterOf(rule)) {
        await openAlert(rule, key, finding, st, now, openByKey);
      }
    }

    // Keys this rule tracks (pending or open) that were not seen this cycle.
    const candidates = new Set();
    for (const [key, st] of state) if (st.ruleId === rule.id) candidates.add(key);
    for (const a of openByKey.values()) if (a.ruleId === rule.id) candidates.add(a.dedupeKey);

    for (const key of candidates) {
      if (seenKeys.has(key)) continue;
      const existing = openByKey.get(key);
      if (!existing) {
        // Pending (never opened) — the consecutive streak is broken.
        state.delete(key);
        continue;
      }
      const st = state.get(key) ?? { ruleId: rule.id, seen: 0, clear: 0 };
      st.seen = 0;
      st.clear += 1;
      if (st.clear >= resolveAfterOf(rule)) {
        await resolveAlert(rule, existing, now, openByKey);
        state.delete(key);
      } else {
        state.set(key, st);
      }
    }
  }

  return {
    /** Seed hysteresis state from alerts already open in Mongo (restart safety). */
    async init() {
      const open = await Alert.find({ status: 'open' }).lean();
      for (const a of open) {
        const rule = rulesById.get(a.ruleId);
        if (!rule) continue; // rule removed — leave the alert untouched
        state.set(a.dedupeKey, { ruleId: rule.id, seen: openAfterOf(rule), clear: 0 });
      }
      return open.length;
    },

    /**
     * Evaluate every rule once.
     * @param {{ now: Date, health?: Record<string, boolean> }} context
     */
    async evaluate(context) {
      if (running) {
        logger.warn('[alerts] previous evaluation still running — skipping this cycle');
        return { skipped: true };
      }
      running = true;
      // suppressed: rule ids (kept for callers/tests); suppressedDetail: why, per rule.
      // A rule whose failed checks are all switched off by feature flags is 'disabled', not
      // suppressed — it isn't meant to run, so it isn't a problem to surface.
      const disabledChecks = new Set(context.disabledChecks ?? []);
      const result = { skipped: false, suppressed: [], suppressedDetail: [], errors: [] };
      try {
        const now = context.now;
        const open = await Alert.find({ status: 'open' }).lean();
        const openByKey = new Map(open.map(a => [a.dedupeKey, a]));

        for (const rule of rules) {
          const failed = (rule.requires ?? []).filter(check => !context.health?.[check]);
          if (failed.length) {
            // Suppressed: don't evaluate, leave counters and open alerts untouched.
            result.suppressed.push(rule.id);
            result.suppressedDetail.push({
              ruleId: rule.id,
              failedChecks: failed,
              disabled: failed.every(check => disabledChecks.has(check)),
            });
            continue;
          }
          let findings;
          try {
            findings = (await rule.evaluate(context)) ?? [];
          } catch (err) {
            logger.error(`[alerts] rule ${rule.id} threw: ${err.message}`);
            result.errors.push(rule.id);
            continue;
          }
          try {
            await applyRule(rule, findings, openByKey, now);
          } catch (err) {
            logger.error(`[alerts] rule ${rule.id} apply failed: ${err.message}`);
            result.errors.push(rule.id);
          }
        }
        return result;
      } finally {
        running = false;
      }
    },

    /** Exposed for tests. */
    _state: state,
  };
}

module.exports = { createEngine, defaultDedupeKey };
