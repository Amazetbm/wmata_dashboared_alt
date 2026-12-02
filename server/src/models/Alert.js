'use strict';
const mongoose = require('mongoose');

const SEVERITY_ENUM = ['info', 'warning', 'critical'];

const alertSchema = new mongoose.Schema({
  type:     { type: String, required: true },            // e.g. 'system.feed_stale'
  mode:     { type: String, enum: ['rail', 'bus', 'system'], required: true },
  scope: {
    kind: { type: String, enum: ['line', 'route', 'station', 'system'], required: true },
    id:   { type: String, required: true },
  },
  severity:     { type: String, enum: SEVERITY_ENUM, required: true },
  peakSeverity: { type: String, enum: SEVERITY_ENUM, required: true },
  status:       { type: String, enum: ['open', 'resolved'], default: 'open' },
  title:    { type: String, required: true },
  message:  { type: String, default: '' },
  details:  { type: mongoose.Schema.Types.Mixed, default: {} },
  ruleId:   { type: String, required: true },
  firstSeenAt: { type: Date, required: true },
  lastSeenAt:  { type: Date, required: true },
  resolvedAt:  { type: Date, default: null },
  count:       { type: Number, default: 1 },              // cycles observed
  dedupeKey:   { type: String, required: true },          // type + scope
}, { minimize: false });

// One open alert per dedupeKey, enforced by the database.
alertSchema.index(
  { dedupeKey: 1 },
  { unique: true, partialFilterExpression: { status: 'open' }, name: 'dedupeKey_open_unique' },
);
alertSchema.index({ status: 1, firstSeenAt: -1 });
alertSchema.index({ mode: 1, severity: 1, status: 1 });
// TTL on resolvedAt managed by ensureTtlIndexes (ALERT_RETENTION_DAYS); open alerts have null and never expire.

module.exports = mongoose.model('Alert', alertSchema);
