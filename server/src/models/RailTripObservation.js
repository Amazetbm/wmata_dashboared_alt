'use strict';
const mongoose = require('mongoose');

/**
 * What the rail alert rules have seen of each GTFS-RT trip, per service date.
 * Persisted so a restart doesn't make every earlier trip look missed.
 * Upserted in one bulkWrite per poller cycle by railTripTracker.
 */
const railTripObservationSchema = new mongoose.Schema({
  serviceDate:    { type: String, required: true },   // YYYYMMDD (GTFS-RT trip.startDate)
  tripId:         { type: String, required: true },
  versionId:      { type: String, default: null },    // GtfsVersion the trip matched when seen
  lineCode:       { type: String, default: null },
  firstSeenAt:    { type: Date, required: true },
  lastSeenAt:     { type: Date, required: true },
  firstVehicleAt: { type: Date, default: null },      // first cycle with a train assigned
  canceledAt:     { type: Date, default: null },      // first cycle marked CANCELED (SR=3)
  updatedAt:      { type: Date, required: true },
});

railTripObservationSchema.index({ serviceDate: 1, tripId: 1 }, { unique: true });
railTripObservationSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 2 * 24 * 3600 });

module.exports = mongoose.model('RailTripObservation', railTripObservationSchema);
