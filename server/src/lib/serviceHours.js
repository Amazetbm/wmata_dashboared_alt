'use strict';
const { DateTime } = require('luxon');

const SERVICE_START_HOUR = 5; // 5 AM ET
const SERVICE_END_HOUR   = 1; // 1 AM ET (next calendar day)

/**
 * True when `date` falls within WMATA service hours (5 AM – 1 AM Eastern).
 * Uses wall-clock Eastern time, so it is correct across DST transitions.
 * @param {Date} date
 */
function isServiceHours(date) {
  const hour = DateTime.fromJSDate(date, { zone: 'America/New_York' }).hour;
  return hour >= SERVICE_START_HOUR || hour < SERVICE_END_HOUR;
}

module.exports = { isServiceHours };
