'use strict';

// Rule registry. Step 2 adds rail rules, Step 3 adds bus rules.
// Rules that take thresholds from env are built from config so tests can pass their own.
const feedStale = require('./system/feedStale');
const { createScheduleLoadFailedRule }    = require('./system/scheduleLoadFailed');
const { createScheduleMatchDegradedRule } = require('./system/scheduleMatchDegraded');
const { createScheduleExpiringRule }      = require('./system/scheduleExpiring');
const { createMissedTripsRule }   = require('./rail/missedTrips');
const { createCanceledTripsRule } = require('./rail/canceledTrips');
const { createLineOnTimeRule }    = require('./rail/lineOnTime');
const { createBunchingGapRule }   = require('./rail/bunchingGap');
const { createElevatorOutageRule } = require('./rail/elevatorOutage');

/** @param {ReturnType<import('../config').loadConfig>} config */
function buildRules(config) {
  return [
    feedStale,
    // Schedule health — require no health checks, so they fire when schedule rules can't
    createScheduleLoadFailedRule(config),
    createScheduleMatchDegradedRule(config),
    createScheduleExpiringRule(config),
    createMissedTripsRule(config),
    createCanceledTripsRule(config),
    createLineOnTimeRule(config),
    createBunchingGapRule(config),
    createElevatorOutageRule(config),
  ];
}

module.exports = { buildRules };
