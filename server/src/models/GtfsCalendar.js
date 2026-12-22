const mongoose = require('mongoose');

// calendar.txt rows (weekly service pattern + date range), versioned like the other GTFS
// collections. WMATA's bus feed uses it (since 2026-12); the rail feed has no calendar.txt
// and defines service through calendar_dates.txt alone. See lib/gtfsStatic/serviceCalendar.js.
const gtfsCalendarSchema = new mongoose.Schema({
  version:   { type: mongoose.Schema.Types.ObjectId, ref: 'GtfsVersion', required: true },
  serviceId: { type: String, required: true },
  mon: { type: Number, default: 0 },
  tue: { type: Number, default: 0 },
  wed: { type: Number, default: 0 },
  thu: { type: Number, default: 0 },
  fri: { type: Number, default: 0 },
  sat: { type: Number, default: 0 },
  sun: { type: Number, default: 0 },
  startDate: { type: String }, // "YYYYMMDD"
  endDate:   { type: String }, // "YYYYMMDD"
});

gtfsCalendarSchema.index({ version: 1, serviceId: 1 });

module.exports = mongoose.model('GtfsCalendar', gtfsCalendarSchema);
