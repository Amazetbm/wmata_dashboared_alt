'use strict';

const { DateTime } = require('luxon');
const GtfsCalendar = require('../../models/GtfsCalendar');
const GtfsCalendarDate = require('../../models/GtfsCalendarDate');

/** GtfsCalendar weekday fields, indexed by luxon weekday − 1 (Monday = 1). */
const WEEKDAY_FIELDS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

/**
 * Service IDs running on a date, per the GTFS spec:
 *   1. calendar.txt rows whose weekday flag is set and whose start_date–end_date covers the date
 *   2. then calendar_dates.txt for that date: exception_type 1 adds, 2 removes
 * A feed may use either file or both (WMATA rail: calendar_dates only; bus: both).
 * Pure — the weekday comes from the date string, never the clock.
 *
 * @param {string} dateStr  "YYYY-MM-DD" (agency local service date)
 * @param {Array<{serviceId, mon, tue, wed, thu, fri, sat, sun, startDate, endDate}>} calendars
 * @param {Array<{serviceId, date, exceptionType}>} calendarDates  rows for any dates (filtered here)
 * @returns {string[]} sorted
 */
function activeServiceIdsFor(dateStr, calendars, calendarDates) {
  const day = DateTime.fromISO(dateStr, { zone: 'UTC' });
  if (!day.isValid) throw new Error(`Invalid service date: ${dateStr}`);
  const gtfsDate = day.toFormat('yyyyMMdd');
  const weekdayField = WEEKDAY_FIELDS[day.weekday - 1];

  const active = new Set();
  for (const c of calendars) {
    if (Number(c[weekdayField]) !== 1) continue;
    if (c.startDate && gtfsDate < c.startDate) continue;
    if (c.endDate && gtfsDate > c.endDate) continue;
    active.add(c.serviceId);
  }
  const removed = new Set();
  for (const e of calendarDates) {
    if (e.date !== gtfsDate) continue;
    if (e.exceptionType === 1) active.add(e.serviceId);
    else if (e.exceptionType === 2) removed.add(e.serviceId);
  }
  for (const id of removed) active.delete(id);
  return [...active].sort();
}

/**
 * Active service IDs for a date from a loaded version (GtfsCalendar + GtfsCalendarDate).
 *
 * @param {string} dateStr  "YYYY-MM-DD"
 * @param {import('mongoose').Types.ObjectId} versionId
 * @returns {Promise<string[]>}
 */
async function getActiveServiceIdsDb(dateStr, versionId) {
  const gtfsDate = dateStr.replace(/-/g, '');
  const [calendars, calendarDates] = await Promise.all([
    GtfsCalendar.find({ version: versionId }).lean(),
    GtfsCalendarDate.find({ version: versionId, date: gtfsDate }).lean(),
  ]);
  return activeServiceIdsFor(dateStr, calendars, calendarDates);
}

/**
 * Every service ID a version can run, and the overall service date range
 * (calendar.txt rows ∪ calendar_dates additions). Used by validation and version meta.
 *
 * @param {import('mongoose').Types.ObjectId} versionId
 * @returns {Promise<{ serviceIds: string[], start: string, end: string }>}  start/end "YYYYMMDD" or ''
 */
async function getServiceSummary(versionId) {
  const [calendars, added] = await Promise.all([
    GtfsCalendar.find({ version: versionId }, { serviceId: 1, startDate: 1, endDate: 1 }).lean(),
    GtfsCalendarDate.find({ version: versionId, exceptionType: 1 }, { serviceId: 1, date: 1 }).lean(),
  ]);
  const ids = new Set();
  let start = '';
  let end = '';
  const widen = (from, to) => {
    if (from && (!start || from < start)) start = from;
    if (to && (!end || to > end)) end = to;
  };
  for (const c of calendars) { ids.add(c.serviceId); widen(c.startDate, c.endDate); }
  for (const e of added) { ids.add(e.serviceId); widen(e.date, e.date); }
  return { serviceIds: [...ids].sort(), start, end };
}

module.exports = { activeServiceIdsFor, getActiveServiceIdsDb, getServiceSummary, WEEKDAY_FIELDS };
