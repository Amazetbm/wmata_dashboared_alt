'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const GtfsVersion = require('../../models/GtfsVersion');
const GtfsRoute = require('../../models/GtfsRoute');
const GtfsTrip = require('../../models/GtfsTrip');
const GtfsStopTime = require('../../models/GtfsStopTime');
const GtfsCalendarDate = require('../../models/GtfsCalendarDate');
const GtfsCalendar = require('../../models/GtfsCalendar');
const { getTripWindows, getActiveServiceIds, pruneTripWindowCache, _tripWindowCacheSizes } = require('../../lib/gtfsStatic/schedule');

let mongod;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
afterEach(async () => {
  pruneTripWindowCache([]);
  const db = mongoose.connection.db;
  for (const c of await db.listCollections().toArray()) await db.dropCollection(c.name).catch(() => {});
});

/**
 * One rail version with the given trips. Each trip: { tripId, serviceId, stops: [[arrSec, depSec], ...] }.
 * calendar: { serviceId: [YYYYMMDD, ...] }
 */
async function makeVersion({ feedDate, trips, calendar, routeId = 'RED', lineCode = 'RD' }) {
  const v = await GtfsVersion.create({ feedHash: `h-${feedDate}`, feedDate, mode: 'rail', status: 'active' });
  await GtfsRoute.create({ version: v._id, routeId, lineCode, longName: 'Red' });
  for (const t of trips) {
    await GtfsTrip.create({
      version: v._id, tripId: t.tripId, routeId, serviceId: t.serviceId,
      directionId: t.directionId ?? 0, tripHeadsign: t.headsign ?? 'Glenmont',
    });
    await GtfsStopTime.insertMany(t.stops.map(([arr, dep], i) => ({
      version: v._id, tripId: t.tripId, stopId: `S${i}`, stopSequence: i + 1, arrivalSec: arr, departureSec: dep,
    })));
  }
  for (const [serviceId, dates] of Object.entries(calendar)) {
    for (const date of dates) await GtfsCalendarDate.create({ version: v._id, serviceId, date, exceptionType: 1 });
  }
  return v._id;
}

describe('getTripWindows', () => {
  test('window = first departure → last arrival, as UTC from the Eastern service date', async () => {
    const vid = await makeVersion({
      feedDate: '20261209',
      trips: [{ tripId: 'T1', serviceId: 'WK', stops: [[61200, 61260], [62000, 62060], [64200, 64200]] }], // 17:01–17:50
      calendar: { WK: ['20261211'] },
    });

    const [w] = await getTripWindows('rail', '2026-12-11', [vid]);
    expect(w).toMatchObject({
      key: 'T1|20261211', tripId: 'T1', serviceDate: '2026-12-11', lineCode: 'RD', directionId: 0,
      headsign: 'Glenmont', startSec: 61260, endSec: 64200, versionId: String(vid),
    });
    // 17:01 EST = 22:01Z; 17:50 EST = 22:50Z
    expect(w.start.toISOString()).toBe('2026-12-11T22:01:00.000Z');
    expect(w.end.toISOString()).toBe('2026-12-11T22:50:00.000Z');
  });

  test("after-midnight trips belong to yesterday's service date (seconds ≥ 86400)", async () => {
    const vid = await makeVersion({
      feedDate: '20261209',
      trips: [
        { tripId: 'LATE', serviceId: 'WK', stops: [[86100, 86100], [88200, 88200]] },  // 23:55 → 00:30 next day
        { tripId: 'DAY', serviceId: 'WK', stops: [[36000, 36000], [39600, 39600]] },
      ],
      calendar: { WK: ['20261210'] },
    });

    const yesterday = await getTripWindows('rail', '2026-12-10', [vid]);
    const late = yesterday.find(w => w.tripId === 'LATE');
    expect(late.key).toBe('LATE|20261210');
    expect(late.end.toISOString()).toBe('2026-12-11T05:30:00.000Z'); // 00:30 EST on the 11th
    // Not running on the 11th's own service date
    expect(await getTripWindows('rail', '2026-12-11', [vid])).toEqual([]);
  });

  test('DST: a 25-hour day keeps the clock-time anchor (fall back, 2026-11-01)', async () => {
    const vid = await makeVersion({
      feedDate: '20261028',
      trips: [{ tripId: 'N', serviceId: 'SU', stops: [[43200, 43200], [46800, 46800]] }], // noon → 13:00
      calendar: { SU: ['20261101'] },
    });
    const [w] = await getTripWindows('rail', '2026-11-01', [vid]);
    // GTFS seconds count from noon − 12h, so noon local = 17:00Z (EST after fall back)
    expect(w.start.toISOString()).toBe('2026-11-01T17:00:00.000Z');
  });

  test('two versions: each returns its own trips and service dates', async () => {
    const oldV = await makeVersion({
      feedDate: '20261110',
      trips: [{ tripId: 'OLD_1', serviceId: 'WK', stops: [[60000, 60000], [63000, 63000]] }],
      calendar: { WK: ['20261210'] },
    });
    const newV = await makeVersion({
      feedDate: '20261209',
      trips: [{ tripId: 'NEW_1', serviceId: 'WK', stops: [[60000, 60000], [63000, 63000]] }],
      calendar: { WK: ['20261211'] },
    });

    expect((await getTripWindows('rail', '2026-12-10', [oldV])).map(w => w.tripId)).toEqual(['OLD_1']);
    expect((await getTripWindows('rail', '2026-12-11', [newV])).map(w => w.tripId)).toEqual(['NEW_1']);
    expect(await getTripWindows('rail', '2026-12-11', [oldV])).toEqual([]);
    const both = await getTripWindows('rail', '2026-12-10', [oldV, newV]);
    expect(both.map(w => w.versionId)).toEqual([String(oldV)]);
  });

  test('cached per version and service date; prune drops versions no longer in use', async () => {
    const vid = await makeVersion({
      feedDate: '20261209',
      trips: [{ tripId: 'T1', serviceId: 'WK', stops: [[60000, 60000], [63000, 63000]] }],
      calendar: { WK: ['20261211', '20261212'] },
    });
    const spy = jest.spyOn(GtfsStopTime, 'aggregate');

    await getTripWindows('rail', '2026-12-11', [vid]);
    await getTripWindows('rail', '2026-12-11', [vid]);
    await getTripWindows('rail', '2026-12-12', [vid]);
    expect(spy).toHaveBeenCalledTimes(1);            // one aggregation per version
    expect(_tripWindowCacheSizes()).toEqual({ spans: 1, windows: 2 });

    pruneTripWindowCache([String(vid)]);
    expect(_tripWindowCacheSizes()).toEqual({ spans: 1, windows: 2 });
    pruneTripWindowCache([]);
    expect(_tripWindowCacheSizes()).toEqual({ spans: 0, windows: 0 });
    spy.mockRestore();
  });
});

describe('getTripWindows — bus feed with service in calendar.txt', () => {
  /** The 2026-12 WMATA bus shape: base service in calendar.txt, calendar_dates only removes. */
  async function makeBusVersion() {
    const v = await GtfsVersion.create({ feedHash: 'bus-cal', feedDate: '20261217', mode: 'bus', status: 'active' });
    await GtfsRoute.create({ version: v._id, routeId: 'D20', lineCode: 'D20', longName: 'D20' });
    const trips = [
      { tripId: 'WD1', serviceId: 'WD', stops: [[28800, 28800], [30600, 30600]] }, // 08:00–08:30
      { tripId: 'WD2', serviceId: 'WD', stops: [[61200, 61200], [63000, 63000]] }, // 17:00–17:30
      { tripId: 'SA1', serviceId: 'SA', stops: [[36000, 36000], [37800, 37800]] },
    ];
    for (const t of trips) {
      await GtfsTrip.create({ version: v._id, tripId: t.tripId, routeId: 'D20', serviceId: t.serviceId, directionId: 0, tripHeadsign: 'X' });
      await GtfsStopTime.insertMany(t.stops.map(([arr, dep], i) => ({
        version: v._id, tripId: t.tripId, stopId: `S${i}`, stopSequence: i + 1, arrivalSec: arr, departureSec: dep,
      })));
    }
    await GtfsCalendar.insertMany([
      { version: v._id, serviceId: 'WD', mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 0, sun: 0, startDate: '20261217', endDate: '20270326' },
      { version: v._id, serviceId: 'SA', mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 1, sun: 0, startDate: '20261217', endDate: '20270326' },
    ]);
    await GtfsCalendarDate.create({ version: v._id, serviceId: 'WD', date: '20261225', exceptionType: 2 });
    return v._id;
  }

  test('weekday windows come from calendar.txt (previously 0 — calendar_dates had only removals)', async () => {
    const vid = await makeBusVersion();
    expect(await getActiveServiceIds('2026-12-21', vid, 'bus')).toEqual(['WD']);
    const wins = await getTripWindows('bus', '2026-12-21', [vid]);
    expect(wins.map(w => w.tripId).sort()).toEqual(['WD1', 'WD2']);
    expect(wins.find(w => w.tripId === 'WD2').start.toISOString()).toBe('2026-12-21T22:00:00.000Z'); // 17:00 EST
  });

  test('Saturday and a calendar_dates removal', async () => {
    const vid = await makeBusVersion();
    expect((await getTripWindows('bus', '2026-12-26', [vid])).map(w => w.tripId)).toEqual(['SA1']);
    expect(await getTripWindows('bus', '2026-12-25', [vid])).toEqual([]); // Christmas: WD removed
  });
});
