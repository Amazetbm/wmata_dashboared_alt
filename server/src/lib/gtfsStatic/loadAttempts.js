'use strict';

const GtfsLoadAttempt = require('../../models/GtfsLoadAttempt');

/** Outcomes that count as a successful check of the upstream feed. */
const SUCCESS_OUTCOMES = ['activated', 'pending', 'skipped-same-hash'];

/**
 * Insert a 'running' attempt. Never throws — the attempt log must not break a load.
 * @returns {Promise<import('mongoose').Types.ObjectId|null>}
 */
async function startAttempt({ mode, trigger = 'manual', startedAt }) {
  try {
    const doc = await GtfsLoadAttempt.create({ mode, trigger, startedAt, outcome: 'running' });
    return doc._id;
  } catch (err) {
    console.error(`[gtfs-static] could not record ${mode} load attempt: ${err.message}`);
    return null;
  }
}

/**
 * Close an attempt with its outcome and whatever the load recorded in `progress`.
 * Never throws.
 *
 * @param {*} attemptId
 * @param {{ outcome: string, reason?: string|null, finishedAt: Date, startedAt: Date, progress: object }} r
 */
async function finishAttempt(attemptId, { outcome, reason = null, finishedAt, startedAt, progress }) {
  if (!attemptId) return;
  try {
    await GtfsLoadAttempt.updateOne({ _id: attemptId }, {
      $set: {
        outcome,
        reason,
        finishedAt,
        step:        progress.step ?? null,
        versionId:   progress.versionId ?? null,
        feedDate:    progress.feedDate || null,
        feedEndDate: progress.feedEndDate || null,
        feedVersion: progress.feedVersion || null,
        counts:      progress.counts ?? {},
        durationSec: Math.round((finishedAt - startedAt) / 100) / 10,
        peakRssMB:   progress.peakRssMB ?? null,
      },
    });
  } catch (err) {
    console.error(`[gtfs-static] could not finish load attempt ${attemptId}: ${err.message}`);
  }
}

/**
 * Attempts still 'running' that started before `olderThan` belong to a process that died (or a
 * load that hung past its timeout). Mark them failed so they don't read as in progress forever.
 *
 * @param {'rail'|'bus'} mode
 * @param {Date} olderThan
 * @param {Date} now
 * @returns {Promise<number>} attempts marked
 */
async function markInterruptedAttempts(mode, olderThan, now) {
  const res = await GtfsLoadAttempt.updateMany(
    { mode, outcome: 'running', startedAt: { $lt: olderThan } },
    { $set: { outcome: 'failed', reason: 'interrupted (process restarted)', finishedAt: now } },
  );
  return res.modifiedCount ?? 0;
}

const summarize = a => (a ? {
  startedAt:   a.startedAt,
  finishedAt:  a.finishedAt,
  trigger:     a.trigger,
  outcome:     a.outcome,
  reason:      a.reason,
  step:        a.step,
  durationSec: a.durationSec,
  feedDate:    a.feedDate,
  feedEndDate: a.feedEndDate,
  counts:      a.counts,
} : null);

/**
 * Latest attempt and latest successful attempt for a mode.
 * @param {'rail'|'bus'} mode
 * @returns {Promise<{ lastAttempt: object|null, lastSuccess: object|null }>}
 */
async function getAttemptSummary(mode) {
  const [lastAttempt, lastSuccess] = await Promise.all([
    GtfsLoadAttempt.findOne({ mode }).sort({ startedAt: -1 }).lean(),
    GtfsLoadAttempt.findOne({ mode, outcome: { $in: SUCCESS_OUTCOMES } }).sort({ startedAt: -1 }).lean(),
  ]);
  return { lastAttempt: summarize(lastAttempt), lastSuccess: summarize(lastSuccess) };
}

module.exports = {
  SUCCESS_OUTCOMES, startAttempt, finishAttempt, markInterruptedAttempts, getAttemptSummary,
};
