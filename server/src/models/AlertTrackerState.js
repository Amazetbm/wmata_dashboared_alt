'use strict';
const mongoose = require('mongoose');

/**
 * Small keyed state documents for alert trackers that must survive a restart
 * (e.g. _id 'railTripTracker' → { coverageStart, lastCycleAt }).
 */
const alertTrackerStateSchema = new mongoose.Schema({
  _id:           { type: String },
  coverageStart: { type: Date, default: null },
  lastCycleAt:   { type: Date, default: null },
}, { minimize: false });

module.exports = mongoose.model('AlertTrackerState', alertTrackerStateSchema);
