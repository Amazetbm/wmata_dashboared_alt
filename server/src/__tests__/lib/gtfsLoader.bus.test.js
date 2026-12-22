'use strict';

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const AdmZip = require('adm-zip');

const GtfsVersion = require('../../models/GtfsVersion');
const GtfsRoute = require('../../models/GtfsRoute');
const GtfsStop = require('../../models/GtfsStop');
const GtfsCalendar = require('../../models/GtfsCalendar');
const GtfsCalendarDate = require('../../models/GtfsCalendarDate');
const GtfsTrip = require('../../models/GtfsTrip');
const GtfsStopTime = require('../../models/GtfsStopTime');

const { loadGtfsStatic, cleanupPreviousVersions, deleteVersionData, isLoadInProgress } = require('../../lib/gtfsStatic/loader');

// Use small thresholds in tests to avoid inserting hundreds of thousands of rows.
const BUS_TEST_OPTS = { minRoutes: 2, minStopTimeCount: 5 };
const load = (opts = {}) => loadGtfsStatic({ ...BUS_TEST_OPTS, ...opts });

const FEED_INFO = `feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date
WMATA,http://www.wmata.com,en,20261101,20991231
`;

const AGENCY = `agency_id,agency_name,agency_url,agency_timezone,agency_lang
1,WMATA,http://www.wmata.com,America/New_York,en
`;

const BUS_ROUTES = `route_id,agency_id,route_short_name,route_long_name,route_type
A11,1,A11,Bus Route A11,3
B30,1,B30,Bus Route B30,3
`;

const BUS_STOPS = `stop_id,stop_name,stop_lat,stop_lon,location_type,stop_code
1001,First Stop,38.9,-77.0,0,BUS_1001
1002,Second Stop,38.91,-77.01,0,BUS_1002
`;

const BUS_CALENDAR_DATES = `service_id,date,exception_type
WD,20261103,1
WD,20261104,1
`;

const BUS_TRIPS = `route_id,service_id,trip_id,trip_headsign,direction_id
A11,WD,trip_A11_1,Eastbound,0
B30,WD,trip_B30_1,Westbound,1
`;

function buildStopTimes(label = 'stop_times') {
  const rows = [`trip_id,arrival_time,departure_time,stop_id,stop_sequence`];
  for (let i = 1; i <= 6; i++) {
    rows.push(`trip_A11_1,08:0${i}:00,08:0${i}:00,1001,${i}`);
  }
  return rows.join('\n') + '\n';
}

function buildBusZip(opts = {}) {
  const zip = new AdmZip();
  zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
  zip.addFile('agency.txt',    Buffer.from(AGENCY));
  zip.addFile('routes.txt',    Buffer.from(BUS_ROUTES));
  zip.addFile('stops.txt',     Buffer.from(BUS_STOPS));
  zip.addFile('calendar_dates.txt', Buffer.from(BUS_CALENDAR_DATES));
  zip.addFile('trips.txt',     Buffer.from(BUS_TRIPS));
  if (!opts.omitTimepointTimes) {
    zip.addFile('timepoint_times.txt', Buffer.from(opts.timepointContent ?? buildStopTimes('timepoint_times')));
  } else {
    zip.addFile('stop_times.txt', Buffer.from(opts.stopTimesContent ?? buildStopTimes('stop_times')));
  }
  if (opts.hash) zip.addFile('_hash.txt', Buffer.from(opts.hash));
  return zip.toBuffer();
}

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
  const db = mongoose.connection.db;
  const collections = await db.listCollections().toArray();
  for (const c of collections) {
    await db.dropCollection(c.name).catch(() => {});
  }
});

describe('loadGtfsStatic (bus mode)', () => {
  it('creates GtfsVersion with mode=bus and status=active', async () => {
    await load({ mode: 'bus', zipBuffer: buildBusZip() });

    const version = await GtfsVersion.findOne({ status: 'active', mode: 'bus' });
    expect(version).not.toBeNull();
    expect(version.mode).toBe('bus');
    expect(version.feedDate).toBe('20261101');
  });

  it('sets lineCode = route_id for bus routes (no ROUTE_TO_LINE mapping)', async () => {
    await load({ mode: 'bus', zipBuffer: buildBusZip() });

    const version = await GtfsVersion.findOne({ status: 'active', mode: 'bus' });
    const route = await GtfsRoute.findOne({ version: version._id, routeId: 'A11' });
    expect(route).not.toBeNull();
    expect(route.lineCode).toBe('A11');
  });

  it('sets wmataCode from stop_code field for bus stops', async () => {
    await load({ mode: 'bus', zipBuffer: buildBusZip() });

    const version = await GtfsVersion.findOne({ status: 'active', mode: 'bus' });
    const stop = await GtfsStop.findOne({ version: version._id, stopId: '1001' });
    expect(stop).not.toBeNull();
    expect(stop.wmataCode).toBe('BUS_1001');
  });

  it('loads stop_times.txt filtered to timepoints even when timepoint_times.txt is present', async () => {
    // timepoint_times.txt is missing a timepoint row (as WMATA's 2026-12-17 feed was: 747 D20
    // first stops); stop_times.txt is complete. stop_times.txt is the source of truth.
    const stopTimes = [
      'trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint',
      'trip_A11_1,08:01:00,08:01:00,1001,1,1',
      'trip_A11_1,08:02:00,08:02:00,1001,2,0',
      'trip_A11_1,08:03:00,08:03:00,1001,3,1',
      'trip_A11_1,08:04:00,08:04:00,1001,4,1',
      'trip_B30_1,09:01:00,09:01:00,1002,1,1',
      'trip_B30_1,09:02:00,09:02:00,1002,2,0',
      'trip_B30_1,09:03:00,09:03:00,1002,3,1',
    ].join('\n') + '\n';
    const timepointTimes = [
      'trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint',
      // trip_A11_1 first stop missing
      'trip_A11_1,08:03:00,08:03:00,1001,3,1',
      'trip_A11_1,08:04:00,08:04:00,1001,4,1',
      'trip_B30_1,09:01:00,09:01:00,1002,1,1',
      'trip_B30_1,09:03:00,09:03:00,1002,3,1',
    ].join('\n') + '\n';
    const zip = new AdmZip();
    zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
    zip.addFile('agency.txt',    Buffer.from(AGENCY));
    zip.addFile('routes.txt',    Buffer.from(BUS_ROUTES));
    zip.addFile('stops.txt',     Buffer.from(BUS_STOPS));
    zip.addFile('calendar_dates.txt', Buffer.from(BUS_CALENDAR_DATES));
    zip.addFile('trips.txt',     Buffer.from(BUS_TRIPS));
    zip.addFile('stop_times.txt', Buffer.from(stopTimes));
    zip.addFile('timepoint_times.txt', Buffer.from(timepointTimes));

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await load({ mode: 'bus', zipBuffer: zip.toBuffer(), minStopTimeCount: 2 });
      const logs = logSpy.mock.calls.map(c => String(c[0]));
      // Cross-check is logged with the row delta and the route that differs
      expect(logs.some(l => /timepoint cross-check: stop_times\.txt 5, timepoint_times\.txt 4, delta \+1; routes differing \(1\): A11 \+1/.test(l)))
        .toBe(true);
    } finally {
      logSpy.mockRestore();
    }

    const version = await GtfsVersion.findOne({ status: 'active', mode: 'bus' });
    const rows = await GtfsStopTime.find({ version: version._id, tripId: 'trip_A11_1' }).sort({ stopSequence: 1 }).lean();
    expect(rows.map(r => r.stopSequence)).toEqual([1, 3, 4]); // first stop present, non-timepoints dropped
    expect(await GtfsStopTime.countDocuments({ version: version._id })).toBe(5);
  });

  it('treats an empty/missing timepoint column as exact (GTFS spec)', async () => {
    // buildStopTimes() has no timepoint column: all 6 rows are timepoints
    await load({ mode: 'bus', zipBuffer: buildBusZip({ omitTimepointTimes: true }) });
    const version = await GtfsVersion.findOne({ status: 'active', mode: 'bus' });
    expect(await GtfsStopTime.countDocuments({ version: version._id })).toBe(6);
  });

  it('falls back to timepoint_times.txt with a warning when stop_times.txt is absent', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await load({ mode: 'bus', zipBuffer: buildBusZip() }); // timepoint_times.txt only
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('stop_times.txt not found'));
    } finally {
      warnSpy.mockRestore();
    }
    const version = await GtfsVersion.findOne({ status: 'active', mode: 'bus' });
    expect(await GtfsStopTime.countDocuments({ version: version._id })).toBe(6);
  });

  it('loads calendar.txt and activates a feed whose calendar_dates only removes service', async () => {
    // The 2026-12 WMATA bus feed shape: base service in calendar.txt, removals in calendar_dates
    const calendar = [
      'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date',
      'WD,1,1,1,1,1,0,0,20261101,20270331',
      'SA,0,0,0,0,0,1,0,20261101,20270331',
    ].join('\n') + '\n';
    const removalsOnly = 'service_id,date,exception_type\nWD,20261225,2\n';
    const zip = new AdmZip();
    zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
    zip.addFile('agency.txt',    Buffer.from(AGENCY));
    zip.addFile('routes.txt',    Buffer.from(BUS_ROUTES));
    zip.addFile('stops.txt',     Buffer.from(BUS_STOPS));
    zip.addFile('calendar.txt',  Buffer.from(calendar));
    zip.addFile('calendar_dates.txt', Buffer.from(removalsOnly));
    zip.addFile('trips.txt',     Buffer.from(BUS_TRIPS));
    zip.addFile('stop_times.txt', Buffer.from(buildStopTimes()));

    await load({ mode: 'bus', zipBuffer: zip.toBuffer() });

    const version = await GtfsVersion.findOne({ status: 'active', mode: 'bus' }).lean();
    expect(version).not.toBeNull();
    const cal = await GtfsCalendar.find({ version: version._id }).sort({ serviceId: 1 }).lean();
    expect(cal.map(c => [c.serviceId, c.mon, c.fri, c.sat, c.sun, c.startDate, c.endDate])).toEqual([
      ['SA', 0, 0, 1, 0, '20261101', '20270331'],
      ['WD', 1, 1, 0, 0, '20261101', '20270331'],
    ]);
    expect(version.meta.serviceIdCount).toBe(2);
    expect(version.meta.serviceDateRange).toEqual({ start: '20261101', end: '20270331' });
  });

  it('deleteVersionData removes calendar rows with the rest of the version', async () => {
    const calendar = 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nWD,1,1,1,1,1,0,0,20261101,20270331\n';
    const zip = new AdmZip();
    zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
    zip.addFile('agency.txt',    Buffer.from(AGENCY));
    zip.addFile('routes.txt',    Buffer.from(BUS_ROUTES));
    zip.addFile('stops.txt',     Buffer.from(BUS_STOPS));
    zip.addFile('calendar.txt',  Buffer.from(calendar));
    zip.addFile('trips.txt',     Buffer.from(BUS_TRIPS));
    zip.addFile('stop_times.txt', Buffer.from(buildStopTimes()));
    await load({ mode: 'bus', zipBuffer: zip.toBuffer() });
    const version = await GtfsVersion.findOne({ mode: 'bus' }).lean();
    expect(await GtfsCalendar.countDocuments({ version: version._id })).toBe(1);

    await deleteVersionData(version._id);
    expect(await GtfsCalendar.countDocuments({ version: version._id })).toBe(0);
    expect(await GtfsStopTime.countDocuments({ version: version._id })).toBe(0);
  });

  it('rejects a second concurrent load of the same mode with LOAD_IN_PROGRESS (one version created)', async () => {
    const first = load({ mode: 'bus', zipBuffer: buildBusZip({ hash: 'c1' }) });
    expect(isLoadInProgress('bus')).toBe(true);
    expect(isLoadInProgress('rail')).toBe(false);

    await expect(load({ mode: 'bus', zipBuffer: buildBusZip({ hash: 'c2' }), force: true }))
      .rejects.toMatchObject({ code: 'LOAD_IN_PROGRESS' });

    await first;
    expect(isLoadInProgress('bus')).toBe(false);
    expect(await GtfsVersion.countDocuments({ mode: 'bus' })).toBe(1);

    // The guard is released after success, and after failure
    await expect(load({ mode: 'bus', zipBuffer: buildBusZip({ hash: 'c3' }), minRoutes: 999 })).rejects.toThrow(/validation failed/i);
    expect(isLoadInProgress('bus')).toBe(false);
  });

  it('bus and rail versions do not interfere with each other', async () => {
    await load({ mode: 'bus', zipBuffer: buildBusZip() });

    const busVersions = await GtfsVersion.find({ mode: 'bus' });
    const railVersions = await GtfsVersion.find({ mode: 'rail' });
    expect(busVersions).toHaveLength(1);
    expect(railVersions).toHaveLength(0);
  });

  it('skips reload when bus feed hash is unchanged', async () => {
    const zipBuffer = buildBusZip({ hash: 'v1' });
    await load({ mode: 'bus', zipBuffer });

    const versionsBefore = await GtfsVersion.countDocuments({ mode: 'bus' });
    const result = await load({ mode: 'bus', zipBuffer });
    expect(result.skipped).toBe(true);
    expect(await GtfsVersion.countDocuments({ mode: 'bus' })).toBe(versionsBefore);
  });

  it('force=true bypasses hash check and reloads', async () => {
    const zipBuffer = buildBusZip({ hash: 'v1' });
    await load({ mode: 'bus', zipBuffer });

    const result = await load({ mode: 'bus', zipBuffer, force: true });
    expect(result.skipped).toBeUndefined();
    expect(result.newVersionId).toBeDefined();
  });

  it('bus validation fails when routeCount < minRoutes threshold', async () => {
    // Use a threshold higher than the 2 routes in the fixture
    await expect(loadGtfsStatic({ mode: 'bus', minRoutes: 100, minStopTimeCount: 5, zipBuffer: buildBusZip() }))
      .rejects.toThrow('Bus validation failed');

    // Version left as 'loading'
    const v = await GtfsVersion.findOne({ mode: 'bus' });
    expect(v?.status).toBe('loading');
  });

  it('bus validation fails when stopTimeCount < minStopTimeCount threshold', async () => {
    // Use a threshold higher than the 6 rows in the fixture
    await expect(loadGtfsStatic({ mode: 'bus', minRoutes: 2, minStopTimeCount: 1000, zipBuffer: buildBusZip() }))
      .rejects.toThrow('Bus validation failed');
  });

  it('bus validation fails when trip count is 0', async () => {
    const emptyTrips = 'route_id,service_id,trip_id,trip_headsign,direction_id\n'; // header only
    const zip = new AdmZip();
    zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
    zip.addFile('agency.txt',    Buffer.from(AGENCY));
    zip.addFile('routes.txt',    Buffer.from(BUS_ROUTES));
    zip.addFile('stops.txt',     Buffer.from(BUS_STOPS));
    zip.addFile('calendar_dates.txt', Buffer.from(BUS_CALENDAR_DATES));
    zip.addFile('trips.txt',     Buffer.from(emptyTrips));
    zip.addFile('timepoint_times.txt', Buffer.from(buildStopTimes('timepoint_times')));
    zip.addFile('_marker.txt',   Buffer.from('zero-trips'));

    await expect(loadGtfsStatic({ mode: 'bus', minRoutes: 2, minStopTimeCount: 5, zipBuffer: zip.toBuffer() }))
      .rejects.toThrow(/Bus validation failed.*no trips/);

    const v = await GtfsVersion.findOne({ mode: 'bus' });
    expect(v?.status).toBe('loading');
  });

  it('bus validation fails when today is outside the feed date range', async () => {
    // Use a feed that expired in the past (before 2026-11-16)
    const pastFeedInfo = `feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date
WMATA,http://www.wmata.com,en,20260101,20260630
`;
    const zip = new AdmZip();
    zip.addFile('feed_info.txt', Buffer.from(pastFeedInfo));
    zip.addFile('agency.txt',    Buffer.from(AGENCY));
    zip.addFile('routes.txt',    Buffer.from(BUS_ROUTES));
    zip.addFile('stops.txt',     Buffer.from(BUS_STOPS));
    zip.addFile('calendar_dates.txt', Buffer.from(BUS_CALENDAR_DATES));
    zip.addFile('trips.txt',     Buffer.from(BUS_TRIPS));
    zip.addFile('timepoint_times.txt', Buffer.from(buildStopTimes('timepoint_times')));

    await expect(loadGtfsStatic({ mode: 'bus', minRoutes: 2, minStopTimeCount: 5, zipBuffer: zip.toBuffer() }))
      .rejects.toThrow(/Bus validation failed.*feed has expired/);
  });

  it('filters stop_times.txt to timepoint=1 rows when timepoint_times.txt is absent', async () => {
    // 6 rows total: 3 with timepoint=1, 3 with timepoint=0
    const mixedStopTimes = [
      'trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint',
      'trip_A11_1,08:01:00,08:01:00,1001,1,1',
      'trip_A11_1,08:02:00,08:02:00,1001,2,0',
      'trip_A11_1,08:03:00,08:03:00,1001,3,1',
      'trip_A11_1,08:04:00,08:04:00,1001,4,0',
      'trip_A11_1,08:05:00,08:05:00,1001,5,1',
      'trip_A11_1,08:06:00,08:06:00,1001,6,0',
    ].join('\n') + '\n';

    const zip = new AdmZip();
    zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
    zip.addFile('agency.txt',    Buffer.from(AGENCY));
    zip.addFile('routes.txt',    Buffer.from(BUS_ROUTES));
    zip.addFile('stops.txt',     Buffer.from(BUS_STOPS));
    zip.addFile('calendar_dates.txt', Buffer.from(BUS_CALENDAR_DATES));
    zip.addFile('trips.txt',     Buffer.from(BUS_TRIPS));
    zip.addFile('stop_times.txt', Buffer.from(mixedStopTimes));
    zip.addFile('_fallback.txt', Buffer.from('no-timepoint-times-marker'));
    // timepoint_times.txt intentionally absent

    await load({ mode: 'bus', zipBuffer: zip.toBuffer(), minStopTimeCount: 2 });

    const version = await GtfsVersion.findOne({ status: 'active', mode: 'bus' });
    const count = await GtfsStopTime.countDocuments({ version: version._id });
    expect(count).toBe(3); // only the timepoint=1 rows
  });

  it('cleanupPreviousVersions scopes to bus mode only', async () => {
    // Create a stale bus previous version
    const v = await GtfsVersion.create({
      feedHash: 'old-bus-hash',
      feedDate: '20261001',
      mode: 'bus',
      status: 'previous',
      previousSince: new Date(Date.now() - 40 * 3600 * 1000), // 40h > 36h threshold
      lastMatchAt: new Date(),
    });
    // Also create a rail previous version that should NOT be cleaned up
    const railV = await GtfsVersion.create({
      feedHash: 'rail-prev-hash',
      feedDate: '20261001',
      mode: 'rail',
      status: 'previous',
      previousSince: new Date(Date.now() - 40 * 3600 * 1000),
      lastMatchAt: new Date(),
    });

    await cleanupPreviousVersions('bus');

    expect(await GtfsVersion.findById(v._id)).toBeNull();      // bus cleaned up
    expect(await GtfsVersion.findById(railV._id)).not.toBeNull(); // rail untouched
  });
});
