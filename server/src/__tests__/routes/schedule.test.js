'use strict';

jest.mock('../../lib/railGeometry', () => ({
  getStandardRoutes: jest.fn().mockResolvedValue([]),
  getCachedRoutes: jest.fn().mockResolvedValue([]),
}));

// Prevent real HTTP downloads (e.g. from POST /reload's fire-and-forget background call)
jest.mock('axios', () => ({
  get: jest.fn().mockRejectedValue(new Error('axios mocked in tests')),
}));

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const request = require('supertest');
const express = require('express');
const AdmZip = require('adm-zip');

const GtfsVersion = require('../../models/GtfsVersion');
const GtfsStop = require('../../models/GtfsStop');
const GtfsRoute = require('../../models/GtfsRoute');
const GtfsCalendar = require('../../models/GtfsCalendar');
const GtfsLoadAttempt = require('../../models/GtfsLoadAttempt');
const { loadGtfsStatic, computeAndStoreMeta, isLoadInProgress } = require('../../lib/gtfsStatic/loader');

// POST /reload starts the load in the background. It records an attempt in Mongo before it
// fails on the mocked download, so it can still be in flight when the next test starts
// (seen on slower CI runners). Wait until the mode's guard is actually released.
async function waitForLoadIdle(mode, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (isLoadInProgress(mode)) {
    if (Date.now() > deadline) throw new Error(`${mode} load still in progress after ${timeoutMs} ms`);
    await new Promise(r => setTimeout(r, 10));
  }
}

// ---- Fixture data (same as schedule.test.js) ----
const FEED_INFO = `feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version
WMATA,http://www.wmata.com,en,20261027,20261106,1.0
`;
const AGENCY = `agency_id,agency_name,agency_url,agency_timezone,agency_lang
1,WMATA,http://www.wmata.com,America/New_York,en
`;
const ROUTES = `route_id,agency_id,route_short_name,route_long_name,route_type
RED,1,R,Red,1
BLUE,1,B,Blue,1
`;
const STOPS = `stop_id,stop_name,stop_desc,stop_lat,stop_lon,zone_id,location_type,parent_station,wheelchair_boarding,level_id
STN_A01,Metro Center,,38.898303,-77.028099,1,1,,1,
PF_A01_C,Metro Center Platform C,,38.898303,-77.028099,1,0,STN_A01,1,
STN_A02,Farragut North,,38.903192,-77.039766,1,1,,1,
PF_A02_C,Farragut North Platform C,,38.903192,-77.039766,1,0,STN_A02,1,
`;
const { DateTime } = require('luxon');
const TODAY_GTFS = DateTime.now().setZone('America/New_York').toFormat('yyyyMMdd');
const CALENDAR_DATES = `service_id,date,exception_type\nWD,${TODAY_GTFS},1\nWD,20261028,1\nWK,20261031,1\n`;
const TRIPS = `route_id,service_id,trip_id,trip_headsign,direction_id,block_id,shape_id
RED,WD,trip_red_wd_0,Glenmont,0,,RRED_1
BLUE,WD,trip_blue_wd_0,Largo Town Center,0,,RBLU_1
`;
const STOP_TIMES = `trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type,shape_dist_traveled
trip_red_wd_0,06:00:00,06:00:00,PF_A01_C,1,0,0,0
trip_red_wd_0,06:10:00,06:10:00,PF_A02_C,2,0,0,0
trip_blue_wd_0,09:00:00,09:00:00,PF_A01_C,1,0,0,0
trip_blue_wd_0,09:10:00,09:10:00,PF_A02_C,2,0,0,0
`;

function buildZip() {
  const zip = new AdmZip();
  zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
  zip.addFile('agency.txt',    Buffer.from(AGENCY));
  zip.addFile('routes.txt',    Buffer.from(ROUTES));
  zip.addFile('stops.txt',     Buffer.from(STOPS));
  zip.addFile('calendar_dates.txt', Buffer.from(CALENDAR_DATES));
  zip.addFile('trips.txt',     Buffer.from(TRIPS));
  zip.addFile('stop_times.txt', Buffer.from(STOP_TIMES));
  return zip.toBuffer();
}

// ---- Helpers ----

// Load the route once (it reads the env var dynamically per request)
const scheduleRoutes = require('../../routes/schedule');
const app = express();
app.use(express.json());
app.use('/api/schedule', scheduleRoutes);

let mongod;

// Build a zip with no stop_times (for validation gate test)
function buildZipNoStopTimes() {
  const zip = new AdmZip();
  zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
  zip.addFile('agency.txt',    Buffer.from(AGENCY));
  zip.addFile('routes.txt',    Buffer.from(ROUTES));
  zip.addFile('stops.txt',     Buffer.from(STOPS));
  zip.addFile('calendar_dates.txt', Buffer.from(CALENDAR_DATES));
  zip.addFile('trips.txt',     Buffer.from(TRIPS));
  // stop_times.txt intentionally omitted
  return zip.toBuffer();
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  // minStations:1 because the fixture only has 2 stations (threshold is 95 in production)
  await loadGtfsStatic({ zipBuffer: buildZip(), minStations: 1 });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
  delete process.env.GTFS_RAIL_SCHEDULE;
});

// ---- Tests: flag OFF ----

describe('feature flag disabled', () => {
  beforeAll(() => { process.env.GTFS_RAIL_SCHEDULE = 'false'; });
  afterAll(() => { delete process.env.GTFS_RAIL_SCHEDULE; });

  it('GET /api/schedule/status → 503', async () => {
    const res = await request(app).get('/api/schedule/status');
    expect(res.status).toBe(503);
    expect(res.body.error).toBeDefined();
  });

  it('GET /api/schedule/station/A01 → 503', async () => {
    const res = await request(app).get('/api/schedule/station/A01');
    expect(res.status).toBe(503);
  });
});

// ---- Tests: flag ON ----

describe('feature flag enabled', () => {
  beforeAll(() => { process.env.GTFS_RAIL_SCHEDULE = 'true'; });
  afterAll(() => { delete process.env.GTFS_RAIL_SCHEDULE; });

  it('GET /api/schedule/status → 200 with loaded fields', async () => {
    const res = await request(app).get('/api/schedule/status');
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.loaded).toBe(true);
    expect(res.body.feedDate).toBe('20261027');
    expect(typeof res.body.stopCount).toBe('number');
    expect(typeof res.body.tripCount).toBe('number');
    // New meta fields
    expect(res.body.feedVersion).toEqual({ id: expect.any(String), gtfs: '1.0' });
    expect(res.body.routeCount).toBe(2);
    expect(typeof res.body.stopTimeCount).toBe('number');
    expect(res.body.frequencyCount).toBe(0);
    expect(typeof res.body.serviceIdCount).toBe('number');
    expect(res.body.serviceDateRange.start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.body.serviceDateRange.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof res.body.coversToday).toBe('boolean');
    expect(res.body.coversToday).toBe(true);  // TODAY_GTFS in fixture
    expect(res.body.stationsMapped).toEqual({ mapped: 2, total: 2 });
  });

  it('GET /api/schedule/station/A01?date=2026-10-28 → 200 with departures', async () => {
    const res = await request(app).get('/api/schedule/station/A01?date=2026-10-28');
    expect(res.status).toBe(200);
    expect(res.body.station.code).toBe('A01');
    expect(res.body.station.name).toBe('Metro Center');
    expect(Array.isArray(res.body.departures)).toBe(true);
    expect(res.body.departures.length).toBeGreaterThan(0);
    // Each departure has required fields
    for (const d of res.body.departures) {
      expect(d).toHaveProperty('tripId');
      expect(d).toHaveProperty('lineCode');
      expect(d).toHaveProperty('headsign');
      expect(typeof d.departureSec).toBe('number');
      expect(d.departureTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });

  it('GET /api/schedule/station/A01 (no date) → 200', async () => {
    // Just verifies it doesn't 500 when using today's date
    const res = await request(app).get('/api/schedule/station/A01');
    expect([200, 200]).toContain(res.status); // 200 with departures or empty
    expect(res.body.station).toBeDefined();
  });

  it('GET /api/schedule/station/ZZ99 → 404', async () => {
    const res = await request(app).get('/api/schedule/station/ZZ99?date=2026-10-28');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/ZZ99/);
  });

  it('GET /api/schedule/station/A01?date=invalid → 400', async () => {
    const res = await request(app).get('/api/schedule/station/A01?date=not-a-date');
    expect(res.status).toBe(400);
  });

  it('departures are sorted by departureSec ascending', async () => {
    const res = await request(app).get('/api/schedule/station/A01?date=2026-10-28');
    const deps = res.body.departures;
    for (let i = 1; i < deps.length; i++) {
      expect(deps[i].departureSec).toBeGreaterThanOrEqual(deps[i - 1].departureSec);
    }
  });

  it('GET /api/schedule/station/A01?minutes=30 is accepted and returns valid structure', async () => {
    const res = await request(app).get('/api/schedule/station/A01?minutes=30');
    expect(res.status).toBe(200);
    expect(res.body.station.code).toBe('A01');
    expect(Array.isArray(res.body.departures)).toBe(true);
  });

  it('?minutes=0 returns no departures (nothing departs in 0 minutes)', async () => {
    const res = await request(app).get('/api/schedule/station/A01?minutes=0');
    expect(res.status).toBe(200);
    expect(res.body.departures).toHaveLength(0);
  });

  it('status returns null meta fields when computedAt is absent', async () => {
    // Temporarily clear computedAt from the active version
    const version = await GtfsVersion.findOne({ status: 'active' });
    await GtfsVersion.updateOne({ _id: version._id }, { $unset: { 'meta.computedAt': 1 } });
    try {
      const res = await request(app).get('/api/schedule/status');
      expect(res.status).toBe(200);
      expect(res.body.routeCount).toBeNull();
      expect(res.body.stopTimeCount).toBeNull();
      expect(res.body.serviceIdCount).toBeNull();
      expect(res.body.serviceDateRange).toBeNull();
      expect(res.body.stationsMapped).toBeNull();
      expect(res.body.feedVersion).toBeNull();
    } finally {
      // Restore meta
      await computeAndStoreMeta(version._id, '1.0');
    }
  });

  it('POST /api/schedule/reload triggers a reload and returns 200', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); // axios is mocked to reject
    try {
      const res = await request(app).post('/api/schedule/reload');
      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/triggered/i);
      await waitForLoadIdle('rail');
    } finally {
      errSpy.mockRestore();
    }
  });
});

// ---- Tests: validation gate ----

describe('validation gate', () => {
  beforeAll(() => { process.env.GTFS_RAIL_SCHEDULE = 'true'; });
  afterAll(() => { delete process.env.GTFS_RAIL_SCHEDULE; });

  it('feed with no stop_times never becomes active', async () => {
    const activeIdBefore = (await GtfsVersion.findOne({ status: 'active' }))._id.toString();

    // minStations:0 so only the stop_times check fires
    await expect(
      loadGtfsStatic({ zipBuffer: buildZipNoStopTimes(), minStations: 0 })
    ).rejects.toThrow(/Validation failed.*no stop_times/);

    // The failed version must still be 'loading', never promoted to 'active'
    const loading = await GtfsVersion.find({ status: 'loading' });
    expect(loading.length).toBe(1);
    expect(loading[0].status).toBe('loading');

    // The original active version is unchanged
    const active = await GtfsVersion.findOne({ status: 'active' });
    expect(active).not.toBeNull();
    expect(active._id.toString()).toBe(activeIdBefore);

    await GtfsVersion.deleteMany({ status: 'loading' });
  });

  it('feed with too few stations never becomes active', async () => {
    const activeIdBefore = (await GtfsVersion.findOne({ status: 'active' }))._id.toString();

    // The fixture has 2 stations; require 99 to trigger the station-count check.
    // Use a different hash from the main fixture so the hash-skip doesn't fire.
    const zip = new AdmZip();
    zip.addFile('feed_info.txt', Buffer.from(FEED_INFO));
    zip.addFile('agency.txt',    Buffer.from(AGENCY));
    zip.addFile('routes.txt',    Buffer.from(ROUTES));
    zip.addFile('stops.txt',     Buffer.from(STOPS));
    zip.addFile('calendar_dates.txt', Buffer.from(CALENDAR_DATES));
    zip.addFile('trips.txt',     Buffer.from(TRIPS));
    zip.addFile('stop_times.txt', Buffer.from(STOP_TIMES));
    zip.addFile('_marker.txt',   Buffer.from('few-stations'));
    const fewStationsZip = zip.toBuffer();

    await expect(
      loadGtfsStatic({ zipBuffer: fewStationsZip, minStations: 99 })
    ).rejects.toThrow(/Validation failed.*stations mapped/);

    // The failed version must still be 'loading', never promoted to 'active'
    const loading = await GtfsVersion.find({ status: 'loading' });
    expect(loading.length).toBe(1);
    expect(loading[0].status).toBe('loading');

    // The original active version is unchanged
    const active = await GtfsVersion.findOne({ status: 'active' });
    expect(active).not.toBeNull();
    expect(active._id.toString()).toBe(activeIdBefore);

    await GtfsVersion.deleteMany({ status: 'loading' });
  });

  it('POST /api/schedule/reload → 503 when feature disabled', async () => {
    process.env.GTFS_RAIL_SCHEDULE = 'false';
    const res = await request(app).post('/api/schedule/reload');
    expect(res.status).toBe(503);
    process.env.GTFS_RAIL_SCHEDULE = 'true';
  });
});

// ---- Tests: bus object in /api/schedule/status ----

describe('bus object in GET /api/schedule/status', () => {
  let busVersionId;

  beforeAll(async () => {
    process.env.GTFS_RAIL_SCHEDULE = 'true';
    process.env.GTFS_BUS_SCHEDULE = 'true';
    // Create a bus active version with meta
    const busV = await GtfsVersion.create({
      feedHash: 'bus-status-route-test-hash',
      feedDate: '20260913',
      mode: 'bus',
      status: 'active',
      loadedAt: new Date(),
      meta: {
        computedAt: new Date(),
        feedVersion: 'S1000251',
        routeCount: 126,
        stopTimeCount: 680469,
        serviceIdCount: 10,
        stationsMappedCount: 0,
        serviceDateRange: { start: '20260913', end: '20270327' },
      },
    });
    busVersionId = busV._id;
  });

  afterAll(async () => {
    await GtfsVersion.deleteOne({ _id: busVersionId });
    delete process.env.GTFS_BUS_SCHEDULE;
  });

  it('status includes bus object with enabled=true and loaded=true', async () => {
    const res = await request(app).get('/api/schedule/status');
    expect(res.status).toBe(200);
    expect(res.body.bus).toBeDefined();
    expect(res.body.bus.enabled).toBe(true);
    expect(res.body.bus.loaded).toBe(true);
    expect(res.body.bus.feedDate).toBe('2026-09-13');
    expect(typeof res.body.bus.tripCount).toBe('number');
    expect(res.body.bus.timepointStopTimeCount).toBe(680469);
    expect(res.body.bus.routeCount).toBe(126);
    expect(res.body.bus.serviceDateRange).toEqual({
      start: '2026-09-13',
      end: '2027-03-27',
    });
  });

  it('top-level rail routeCount reflects only the rail version', async () => {
    const res = await request(app).get('/api/schedule/status');
    expect(res.status).toBe(200);
    // The rail fixture has 2 routes; bus meta has 126 — rail routeCount must be 2
    expect(res.body.routeCount).toBe(2);
    expect(res.body.enabled).toBe(true);
  });

  it('bus.enabled=false when GTFS_BUS_SCHEDULE is unset/false', async () => {
    process.env.GTFS_BUS_SCHEDULE = 'false';
    const res = await request(app).get('/api/schedule/status');
    expect(res.status).toBe(200);
    expect(res.body.bus).toBeDefined();
    expect(res.body.bus.enabled).toBe(false);
    process.env.GTFS_BUS_SCHEDULE = 'true';
  });

  it('bus.previousVersion is null when no previous bus version exists', async () => {
    const res = await request(app).get('/api/schedule/status');
    expect(res.status).toBe(200);
    expect(res.body.bus).toHaveProperty('previousVersion', null);
  });

  it('bus.pending is null when no pending bus version exists', async () => {
    const res = await request(app).get('/api/schedule/status');
    expect(res.status).toBe(200);
    expect(res.body.bus).toHaveProperty('pending', null);
  });

  it('status exposes lastAttempt / lastSuccess / feedEndDate per mode', async () => {
    const t = ms => new Date(Date.UTC(2026, 11, 22, 12, 0, 0) + ms);
    await GtfsLoadAttempt.create([
      { mode: 'bus', trigger: 'cron', startedAt: t(0), finishedAt: t(30e3), outcome: 'activated', durationSec: 30 },
      { mode: 'bus', trigger: 'catchup', startedAt: t(3600e3), finishedAt: t(3605e3), outcome: 'failed',
        reason: 'Request failed with status code 429', step: 'download' },
    ]);
    try {
      const res = await request(app).get('/api/schedule/status');
      expect(res.status).toBe(200);
      expect(res.body.bus.lastAttempt).toMatchObject({ trigger: 'catchup', outcome: 'failed', reason: 'Request failed with status code 429', step: 'download' });
      expect(res.body.bus.lastSuccess).toMatchObject({ trigger: 'cron', outcome: 'activated', durationSec: 30 });
      expect(res.body.bus.feedEndDate).toBe('2027-03-27'); // pre-feedEndDate version → falls back to meta range
      // Rail fixture was loaded through loadGtfsStatic in beforeAll, so its attempt is logged
      expect(res.body.lastSuccess).toMatchObject({ outcome: 'activated' });
      expect(res.body.feedEndDate).toBe('2026-11-06');
    } finally {
      await GtfsLoadAttempt.deleteMany({ mode: 'bus' });
    }
  });

  it('bus.coversToday follows calendar.txt (no calendar_dates additions needed)', async () => {
    // The 2026-12 bus feed defines base service in calendar.txt only
    let res = await request(app).get('/api/schedule/status');
    expect(res.body.bus.coversToday).toBe(false);

    await GtfsCalendar.create({
      version: busVersionId, serviceId: 'EVERYDAY',
      mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, sun: 1, startDate: '20000101', endDate: '20991231',
    });
    try {
      res = await request(app).get('/api/schedule/status');
      expect(res.body.bus.coversToday).toBe(true);
    } finally {
      await GtfsCalendar.deleteMany({ version: busVersionId });
    }
  });

  it('POST /api/schedule/reload?mode=bus triggers a bus reload', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); // axios is mocked to reject
    const res = await request(app).post('/api/schedule/reload?mode=bus');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: 'Reload triggered', mode: 'bus' });
    await waitForLoadIdle('bus');
    errSpy.mockRestore();
  });

  it('POST /api/schedule/reload?mode=bus → 503 when the bus schedule is disabled', async () => {
    process.env.GTFS_BUS_SCHEDULE = 'false';
    try {
      const res = await request(app).post('/api/schedule/reload?mode=bus');
      expect(res.status).toBe(503);
    } finally {
      process.env.GTFS_BUS_SCHEDULE = 'true';
    }
  });

  it('POST /api/schedule/reload with an unknown mode → 400', async () => {
    const res = await request(app).post('/api/schedule/reload?mode=ferry');
    expect(res.status).toBe(400);
  });

  it('POST /api/schedule/reload → 409 while a load for that mode is running; other mode unaffected', async () => {
    const axios = require('axios');
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let failDownload;
    // Hold the bus zip download open so the first reload stays in flight
    axios.get.mockImplementationOnce(() => new Promise((_, reject) => { failDownload = reject; }));
    try {
      const first = await request(app).post('/api/schedule/reload?mode=bus');
      expect(first.status).toBe(200);

      const second = await request(app).post('/api/schedule/reload?mode=bus');
      expect(second.status).toBe(409);
      expect(second.body).toEqual({ error: 'A bus schedule load is already in progress', mode: 'bus' });

      // Rail isn't blocked by a bus load
      const rail = await request(app).post('/api/schedule/reload?mode=rail');
      expect(rail.status).toBe(200);
    } finally {
      // The load writes its attempt record before it downloads, so the download may not have started yet
      for (let i = 0; !failDownload && i < 1000; i++) await new Promise(r => setTimeout(r, 10));
      failDownload(new Error('released'));
      await waitForLoadIdle('bus');
      await waitForLoadIdle('rail');
    }

    // Once the first load settles (here: failed), a new reload is accepted again
    try {
      const again = await request(app).post('/api/schedule/reload?mode=bus');
      expect(again.status).toBe(200);
      await waitForLoadIdle('bus');
    } finally {
      errSpy.mockRestore();
    }
  });

  describe('with a pending bus version', () => {
    const GtfsTrip = require('../../models/GtfsTrip');
    let pendingId;

    beforeAll(async () => {
      const p = await GtfsVersion.create({
        feedHash: 'bus-pending-status-hash',
        feedDate: '20261209',
        mode: 'bus',
        status: 'pending',
        activateAt: new Date('2026-12-09T05:00:00Z'),
        loadedAt: new Date('2026-12-06T20:05:00Z'),
        meta: {
          computedAt: new Date(),
          feedVersion: 'S2000001',
          routeCount: 140,
          stopTimeCount: 512000,
          serviceIdCount: 8,
          stationsMappedCount: 0,
          serviceDateRange: { start: '20261209', end: '20270530' },
        },
      });
      pendingId = p._id;
      await GtfsTrip.create([
        { version: pendingId, tripId: 'new_1', routeId: 'A11', serviceId: 'WD' },
        { version: pendingId, tripId: 'new_2', routeId: 'A11', serviceId: 'WD' },
        { version: pendingId, tripId: 'new_3', routeId: 'B30', serviceId: 'WD' },
      ]);
    });

    afterAll(async () => {
      await GtfsTrip.deleteMany({ version: pendingId });
      await GtfsVersion.deleteOne({ _id: pendingId });
    });

    it('bus.pending reports feedVersion, feedDate, activateAt and counts', async () => {
      const res = await request(app).get('/api/schedule/status');
      expect(res.status).toBe(200);
      expect(res.body.bus.pending).toEqual({
        feedVersion: 'S2000001',
        feedDate: '2026-12-09',
        activateAt: '2026-12-09T05:00:00.000Z',
        loadedAt: '2026-12-06T20:05:00.000Z',
        routeCount: 140,
        tripCount: 3,
        timepointStopTimeCount: 512000,
        serviceDateRange: { start: '2026-12-09', end: '2027-05-30' },
      });
      // Active bus fields still describe the active version, not the pending one
      expect(res.body.bus.feedDate).toBe('2026-09-13');
      expect(res.body.bus.routeCount).toBe(126);
    });

    it('bus.pending is reported even when no bus version is active yet', async () => {
      await GtfsVersion.updateOne({ _id: busVersionId }, { $set: { status: 'previous' } });
      try {
        const res = await request(app).get('/api/schedule/status');
        expect(res.body.bus.loaded).toBe(false);
        expect(res.body.bus.pending.feedDate).toBe('2026-12-09');
      } finally {
        await GtfsVersion.updateOne({ _id: busVersionId }, { $set: { status: 'active' } });
      }
    });
  });
});

// ---- Tests: GET /api/schedule/bus/routes ----

describe('GET /bus/routes', () => {
  let busVersionId;

  beforeAll(async () => {
    process.env.GTFS_BUS_SCHEDULE = 'true';
    const busV = await GtfsVersion.create({
      feedHash: 'bus-routes-endpoint-test-hash',
      feedDate: '20261027',
      mode: 'bus',
      status: 'active',
      loadedAt: new Date(),
    });
    busVersionId = busV._id;
    await GtfsRoute.create([
      { version: busVersionId, routeId: 'A11', lineCode: 'A11', longName: 'Anacostia' },
      { version: busVersionId, routeId: 'B30', lineCode: 'B30', longName: 'BWI Thurgood Marshall' },
    ]);
  });

  afterAll(async () => {
    await GtfsRoute.deleteMany({ version: busVersionId });
    await GtfsVersion.deleteOne({ _id: busVersionId });
    delete process.env.GTFS_BUS_SCHEDULE;
  });

  it('503 when GTFS_BUS_SCHEDULE=false', async () => {
    process.env.GTFS_BUS_SCHEDULE = 'false';
    const res = await request(app).get('/api/schedule/bus/routes');
    expect(res.status).toBe(503);
    expect(res.body.error).toBeDefined();
    process.env.GTFS_BUS_SCHEDULE = 'true';
  });

  it('200 with two routes when flag is on and bus version is active', async () => {
    const res = await request(app).get('/api/schedule/bus/routes');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toEqual({ routeId: 'A11', shortName: 'A11', longName: 'Anacostia' });
    expect(res.body[1]).toEqual({ routeId: 'B30', shortName: 'B30', longName: 'BWI Thurgood Marshall' });
  });

  it('503 when flag is on but no active bus version exists', async () => {
    await GtfsVersion.updateOne({ _id: busVersionId }, { $set: { status: 'previous' } });
    try {
      const res = await request(app).get('/api/schedule/bus/routes');
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/no active bus/i);
    } finally {
      await GtfsVersion.updateOne({ _id: busVersionId }, { $set: { status: 'active' } });
    }
  });
});
