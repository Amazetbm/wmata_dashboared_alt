'use strict';

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const GtfsVersion = require('../../models/GtfsVersion');
const GtfsCalendar = require('../../models/GtfsCalendar');
const GtfsCalendarDate = require('../../models/GtfsCalendarDate');
const {
  activeServiceIdsFor, getActiveServiceIdsDb, getServiceSummary,
} = require('../../lib/gtfsStatic/serviceCalendar');

/** calendar.txt row: days = 'MTWTFSS' mask like '1111100'. */
const cal = (serviceId, days, startDate, endDate) => {
  const [mon, tue, wed, thu, fri, sat, sun] = days.split('').map(Number);
  return { serviceId, mon, tue, wed, thu, fri, sat, sun, startDate, endDate };
};
const cd = (serviceId, date, exceptionType) => ({ serviceId, date, exceptionType });

// 2026-12-21 Mon · 2026-12-25 Fri (holiday) · 2026-12-26 Sat · 2026-12-27 Sun
describe('activeServiceIdsFor — calendar.txt only', () => {
  const calendars = [
    cal('WD', '1111100', '20261217', '20270326'),
    cal('SA', '0000010', '20261217', '20270326'),
    cal('SU', '0000001', '20261217', '20270326'),
    cal('WD_OLD', '1111100', '20260901', '20261216'), // ended before the sample dates
  ];

  it('picks services by weekday flag', () => {
    expect(activeServiceIdsFor('2026-12-21', calendars, [])).toEqual(['WD']);
    expect(activeServiceIdsFor('2026-12-26', calendars, [])).toEqual(['SA']);
    expect(activeServiceIdsFor('2026-12-27', calendars, [])).toEqual(['SU']);
  });

  it('respects start_date/end_date inclusively', () => {
    expect(activeServiceIdsFor('2026-12-16', calendars, [])).toEqual(['WD_OLD']); // Wed, last day of old
    expect(activeServiceIdsFor('2026-12-17', calendars, [])).toEqual(['WD']);     // Thu, first day of new
    expect(activeServiceIdsFor('2027-03-26', calendars, [])).toEqual(['WD']);     // Fri, last day
    expect(activeServiceIdsFor('2027-03-29', calendars, [])).toEqual([]);         // after end
  });
});

describe('activeServiceIdsFor — calendar_dates only (WMATA rail today)', () => {
  const dates = [
    cd('47_R', '20261221', 1), cd('53_R', '20261221', 1),
    cd('39_R', '20261220', 1),
    cd('47_R', '20261225', 1), cd('47_R', '20261225', 2), // added and removed → removed wins
  ];

  it('returns the additions for the date', () => {
    expect(activeServiceIdsFor('2026-12-21', [], dates)).toEqual(['47_R', '53_R']);
    expect(activeServiceIdsFor('2026-12-20', [], dates)).toEqual(['39_R']);
  });

  it('a removal beats an addition on the same date (previous behavior)', () => {
    expect(activeServiceIdsFor('2026-12-25', [], dates)).toEqual([]);
  });

  it('no rows for the date → no service', () => {
    expect(activeServiceIdsFor('2026-12-22', [], dates)).toEqual([]);
  });
});

describe('activeServiceIdsFor — calendar.txt + calendar_dates', () => {
  const calendars = [cal('WD', '1111100', '20261217', '20270326'), cal('SA', '0000010', '20261217', '20270326')];
  const dates = [
    cd('WD', '20261225', 2),       // Christmas: weekday service removed…
    cd('SA', '20261225', 1),       // …and Saturday service added
    cd('EXTRA', '20261221', 1),    // one-off addition on a weekday
  ];

  it('type 2 removes a calendar.txt service and type 1 adds one on a holiday', () => {
    expect(activeServiceIdsFor('2026-12-25', calendars, dates)).toEqual(['SA']);
  });

  it('type 1 adds a service on top of the weekly pattern', () => {
    expect(activeServiceIdsFor('2026-12-21', calendars, dates)).toEqual(['EXTRA', 'WD']);
  });

  it('exceptions only apply to their own date', () => {
    expect(activeServiceIdsFor('2026-12-24', calendars, dates)).toEqual(['WD']);
  });
});

describe('activeServiceIdsFor — weekday comes from the date string', () => {
  const calendars = [cal('SU', '0000001', '20260101', '20271231'), cal('MO', '1000000', '20260101', '20271231')];

  it.each([
    ['2026-11-01', ['SU']], // fall-back Sunday (25-hour day)
    ['2026-11-02', ['MO']],
    ['2027-03-14', ['SU']], // spring-forward Sunday (23-hour day)
    ['2027-03-15', ['MO']],
  ])('%s → %p', (date, expected) => {
    expect(activeServiceIdsFor(date, calendars, [])).toEqual(expected);
  });

  it('rejects an invalid date', () => {
    expect(() => activeServiceIdsFor('2026-13-01', calendars, [])).toThrow(/Invalid service date/);
  });
});

describe('DB-backed helpers', () => {
  let mongod;
  let versionId;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    const v = await GtfsVersion.create({ feedHash: 'svc-cal', feedDate: '20261217', mode: 'bus', status: 'active' });
    versionId = v._id;
    await GtfsCalendar.insertMany([
      { version: versionId, ...cal('WD', '1111100', '20261217', '20270326') },
      { version: versionId, ...cal('SA', '0000010', '20261219', '20270327') },
    ]);
    await GtfsCalendarDate.insertMany([
      { version: versionId, ...cd('WD', '20261225', 2) },
      { version: versionId, ...cd('HOL', '20261225', 1) },
      { version: versionId, ...cd('XMAS_EVE', '20261224', 1) },
    ]);
    // A different version's rows must not leak in
    const other = await GtfsVersion.create({ feedHash: 'svc-cal-2', feedDate: '20261217', mode: 'rail', status: 'active' });
    await GtfsCalendar.create({ version: other._id, ...cal('OTHER', '1111111', '20200101', '20991231') });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  it('getActiveServiceIdsDb applies calendar + calendar_dates for one version', async () => {
    expect(await getActiveServiceIdsDb('2026-12-21', versionId)).toEqual(['WD']);
    expect(await getActiveServiceIdsDb('2026-12-24', versionId)).toEqual(['WD', 'XMAS_EVE']);
    expect(await getActiveServiceIdsDb('2026-12-25', versionId)).toEqual(['HOL']);
  });

  it('getServiceSummary unions calendar services with calendar_dates additions', async () => {
    expect(await getServiceSummary(versionId)).toEqual({
      serviceIds: ['HOL', 'SA', 'WD', 'XMAS_EVE'],
      start: '20261217',
      end: '20270327',
    });
  });

  it('getServiceSummary of an empty version is empty', async () => {
    expect(await getServiceSummary(new mongoose.Types.ObjectId())).toEqual({ serviceIds: [], start: '', end: '' });
  });
});
