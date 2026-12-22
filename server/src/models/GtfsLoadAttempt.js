'use strict';

const mongoose = require('mongoose');

/**
 * One record per GTFS static load attempt (any trigger), so a stalled or failing schedule is
 * visible in /api/schedule/status and to the system.schedule_* alert rules. Kept 90 days:
 * TTL on startedAt managed by db/ensureTtlIndexes (GTFS_LOAD_ATTEMPT_RETENTION_DAYS).
 */
const OUTCOMES = ['running', 'activated', 'pending', 'skipped-same-hash', 'failed'];
const TRIGGERS = ['startup', 'cron', 'catchup', 'manual', 'force-env'];

const countsSchema = new mongoose.Schema({
  routes:        { type: Number, default: null },
  stops:         { type: Number, default: null },
  calendar:      { type: Number, default: null },
  calendarDates: { type: Number, default: null },
  trips:         { type: Number, default: null },
  stopTimes:     { type: Number, default: null },
}, { _id: false });

const gtfsLoadAttemptSchema = new mongoose.Schema({
  mode:        { type: String, enum: ['rail', 'bus'], required: true },
  trigger:     { type: String, enum: TRIGGERS, default: 'manual' },
  startedAt:   { type: Date, required: true },
  finishedAt:  { type: Date, default: null },
  outcome:     { type: String, enum: OUTCOMES, default: 'running' },
  reason:      { type: String, default: null },  // failure reason (or skip detail)
  step:        { type: String, default: null },  // last step reached (useful on failure/timeout)
  versionId:   { type: mongoose.Schema.Types.ObjectId, ref: 'GtfsVersion', default: null },
  feedDate:    { type: String, default: null },  // YYYYMMDD feed_start_date
  feedEndDate: { type: String, default: null },  // YYYYMMDD feed_end_date
  feedVersion: { type: String, default: null },
  counts:      { type: countsSchema, default: () => ({}) },
  durationSec: { type: Number, default: null },
  peakRssMB:   { type: Number, default: null },
});

gtfsLoadAttemptSchema.index({ mode: 1, startedAt: -1 });
gtfsLoadAttemptSchema.index({ mode: 1, outcome: 1, startedAt: -1 });

module.exports = mongoose.model('GtfsLoadAttempt', gtfsLoadAttemptSchema);
module.exports.OUTCOMES = OUTCOMES;
module.exports.TRIGGERS = TRIGGERS;
