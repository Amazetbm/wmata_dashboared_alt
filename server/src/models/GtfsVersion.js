const mongoose = require('mongoose');

const gtfsVersionSchema = new mongoose.Schema({
  feedHash:  { type: String, required: true },
  feedDate:  { type: String, required: true }, // "YYYYMMDD" from feed_info.txt feed_start_date
  // "YYYYMMDD" feed_info.txt feed_end_date (null for versions loaded before 2026-12-22 —
  // readers fall back to meta.serviceDateRange.end)
  feedEndDate: { type: String, default: null },
  agencyTz:  { type: String, default: 'America/New_York' },
  mode:      { type: String, enum: ['rail', 'bus'], default: 'rail', required: true },
  status:    { type: String, enum: ['loading', 'pending', 'active', 'previous', 'stale'], default: 'loading' },
  loadedAt:  { type: Date, default: Date.now },
  // Set only for status 'pending': feed_start_date 00:00 America/New_York
  activateAt: { type: Date, default: null },
  previousSince: { type: Date, default: null },
  lastMatchAt:   { type: Date, default: null },
  // Last time the loader compared the upstream feed against this version (set on every load,
  // changed or not). Startup reloads when this is older than GTFS_STALE_CHECK_HOURS.
  lastCheckedAt: { type: Date, default: null },
  meta: {
    computedAt:          { type: Date, default: null },  // null = meta not yet computed
    feedVersion:         { type: String, default: '' },
    routeCount:          { type: Number, default: 0 },
    stopTimeCount:       { type: Number, default: 0 },
    frequencyCount:      { type: Number, default: 0 },  // always 0 for WMATA
    serviceIdCount:      { type: Number, default: 0 },
    stationsMappedCount: { type: Number, default: 0 },
    serviceDateRange: {
      start: { type: String, default: '' },  // "YYYYMMDD"
      end:   { type: String, default: '' },
    },
  },
});

gtfsVersionSchema.index({ status: 1 });
gtfsVersionSchema.index({ feedHash: 1 });
gtfsVersionSchema.index({ mode: 1, status: 1 });

module.exports = mongoose.model('GtfsVersion', gtfsVersionSchema);
