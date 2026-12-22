'use strict';

/**
 * GtfsLoadAttempt logging, load timeout/abort, and the streamed download with retry.
 * axios is mocked: downloads return a stream of the fixture zip.
 */

jest.mock('axios', () => ({ get: jest.fn() }));

const fs = require('fs');
const os = require('os');
const { Readable, PassThrough } = require('stream');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const AdmZip = require('adm-zip');
const axios = require('axios');

const GtfsVersion = require('../../models/GtfsVersion');
const GtfsStopTime = require('../../models/GtfsStopTime');
const GtfsLoadAttempt = require('../../models/GtfsLoadAttempt');
const {
  loadGtfsStatic, isLoadInProgress, getLoadTimeoutMs, streamInsertCsv,
} = require('../../lib/gtfsStatic/loader');
const { markInterruptedAttempts, getAttemptSummary } = require('../../lib/gtfsStatic/loadAttempts');

const NOW = new Date('2026-12-22T15:00:00Z');

function buildBusZip({ feedStart = '20261201', feedEnd = '20270630', tag = 'a', stopTimes = 6 } = {}) {
  const zip = new AdmZip();
  zip.addFile('feed_info.txt', Buffer.from(
    'feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version\n'
    + `WMATA,http://www.wmata.com,en,${feedStart},${feedEnd},v-${tag}\n`));
  zip.addFile('agency.txt', Buffer.from('agency_id,agency_name,agency_url,agency_timezone\n1,WMATA,http://w,America/New_York\n'));
  zip.addFile('routes.txt', Buffer.from('route_id,route_short_name,route_long_name,route_type\nA11,A11,A,3\nB30,B30,B,3\n'));
  zip.addFile('stops.txt', Buffer.from('stop_id,stop_name,stop_lat,stop_lon,location_type,stop_code\n1001,S1,38.9,-77,0,1001\n'));
  zip.addFile('calendar.txt', Buffer.from(
    'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'
    + `WD,1,1,1,1,1,0,0,${feedStart},${feedEnd}\n`));
  zip.addFile('calendar_dates.txt', Buffer.from('service_id,date,exception_type\nWD,20261225,2\n'));
  zip.addFile('trips.txt', Buffer.from(`route_id,service_id,trip_id,trip_headsign,direction_id\nA11,WD,${tag}_t1,East,0\n`));
  const rows = ['trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint'];
  for (let i = 1; i <= stopTimes; i++) rows.push(`${tag}_t1,08:0${i % 10}:00,08:0${i % 10}:00,1001,${i},1`);
  zip.addFile('stop_times.txt', Buffer.from(rows.join('\n') + '\n'));
  return zip.toBuffer();
}

const BUS = { mode: 'bus', minRoutes: 2, minStopTimeCount: 1, now: NOW };
const streamOf = buf => ({ data: Readable.from([buf]) });
const httpError = status => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });
const attempts = () => GtfsLoadAttempt.find({}).sort({ startedAt: 1, _id: 1 }).lean();
const sleep = ms => new Promise(r => setTimeout(r, ms));

let mongod;
let errSpy;
let logSpy;
let warnSpy;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(() => {
  axios.get.mockReset();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  errSpy.mockRestore(); logSpy.mockRestore(); warnSpy.mockRestore();
  const db = mongoose.connection.db;
  for (const c of await db.listCollections().toArray()) await db.dropCollection(c.name).catch(() => {});
});

describe('GtfsLoadAttempt log', () => {
  test('activated: outcome, trigger, counts, feed dates, version, duration', async () => {
    const res = await loadGtfsStatic({ ...BUS, zipBuffer: buildBusZip(), trigger: 'cron' });
    const [a] = await attempts();
    expect(a).toMatchObject({
      mode: 'bus', trigger: 'cron', outcome: 'activated', reason: null, step: 'done',
      feedDate: '20261201', feedEndDate: '20270630', feedVersion: 'v-a',
      counts: { routes: 2, stops: 1, calendar: 1, calendarDates: 1, trips: 1, stopTimes: 6 },
    });
    expect(String(a.versionId)).toBe(res.newVersionId);
    expect(a.startedAt).toEqual(NOW);
    expect(a.finishedAt.getTime()).toBeGreaterThanOrEqual(NOW.getTime());
    expect(a.durationSec).toBeGreaterThanOrEqual(0);
    // feed_end_date is now stored on the version
    expect((await GtfsVersion.findById(res.newVersionId).lean()).feedEndDate).toBe('20270630');
  });

  test('unchanged feed → skipped-same-hash (counts as a success)', async () => {
    const zipBuffer = buildBusZip();
    await loadGtfsStatic({ ...BUS, zipBuffer });
    await loadGtfsStatic({ ...BUS, zipBuffer, trigger: 'catchup', now: new Date(NOW.getTime() + 60000) });
    const [, second] = await attempts();
    expect(second).toMatchObject({ trigger: 'catchup', outcome: 'skipped-same-hash', feedDate: '20261201', feedEndDate: '20270630' });
    const { lastAttempt, lastSuccess } = await getAttemptSummary('bus');
    expect(lastAttempt.outcome).toBe('skipped-same-hash');
    expect(lastSuccess.outcome).toBe('skipped-same-hash');
  });

  test('future-dated bus feed → pending', async () => {
    await loadGtfsStatic({ ...BUS, zipBuffer: buildBusZip({ feedStart: '20270105' }) });
    expect((await attempts())[0].outcome).toBe('pending');
  });

  test('failed: reason, step and partial counts recorded; version left loading for the sweep', async () => {
    await expect(loadGtfsStatic({ ...BUS, zipBuffer: buildBusZip(), minRoutes: 99 })).rejects.toThrow(/Bus validation failed/);
    const [a] = await attempts();
    expect(a.outcome).toBe('failed');
    expect(a.reason).toMatch(/^Bus validation failed: only 2 routes/);
    expect(a.step).toBe('validate');
    expect(a.counts.stopTimes).toBe(6);
    expect(await GtfsVersion.countDocuments({ status: 'loading' })).toBe(1);
    const { lastAttempt, lastSuccess } = await getAttemptSummary('bus');
    expect(lastAttempt.outcome).toBe('failed');
    expect(lastSuccess).toBeNull();
  });

  test('a concurrent load rejected with LOAD_IN_PROGRESS is not recorded', async () => {
    const first = loadGtfsStatic({ ...BUS, zipBuffer: buildBusZip() });
    await expect(loadGtfsStatic({ ...BUS, zipBuffer: buildBusZip({ tag: 'b' }) })).rejects.toMatchObject({ code: 'LOAD_IN_PROGRESS' });
    await first;
    expect(await attempts()).toHaveLength(1);
  });

  test('markInterruptedAttempts: old running → failed (interrupted); recent and other modes untouched', async () => {
    await GtfsLoadAttempt.create([
      { mode: 'bus', startedAt: new Date(NOW.getTime() - 3 * 3600e3), outcome: 'running' },
      { mode: 'bus', startedAt: new Date(NOW.getTime() - 60e3), outcome: 'running' },
      { mode: 'rail', startedAt: new Date(NOW.getTime() - 3 * 3600e3), outcome: 'running' },
    ]);
    const n = await markInterruptedAttempts('bus', new Date(NOW.getTime() - 20 * 60e3), NOW);
    expect(n).toBe(1);
    const rows = await GtfsLoadAttempt.find({}).sort({ mode: 1, startedAt: 1 }).lean();
    expect(rows.map(r => [r.mode, r.outcome])).toEqual([['bus', 'failed'], ['bus', 'running'], ['rail', 'running']]);
    expect(rows[0].reason).toBe('interrupted (process restarted)');
  });

  test('GTFS_LOAD_TIMEOUT_MIN parsing', () => {
    expect(getLoadTimeoutMs({})).toBe(20 * 60000);
    expect(getLoadTimeoutMs({ GTFS_LOAD_TIMEOUT_MIN: '5' })).toBe(5 * 60000);
    expect(getLoadTimeoutMs({ GTFS_LOAD_TIMEOUT_MIN: '0.5' })).toBe(30000);
    expect(getLoadTimeoutMs({ GTFS_LOAD_TIMEOUT_MIN: '0' })).toBe(20 * 60000);
    expect(getLoadTimeoutMs({ GTFS_LOAD_TIMEOUT_MIN: 'x' })).toBe(20 * 60000);
  });
});

describe('load timeout', () => {
  test('times out mid-load: attempt failed, active version kept, partial version discarded, guard held until the work stops', async () => {
    const first = await loadGtfsStatic({ ...BUS, zipBuffer: buildBusZip({ tag: 'a' }) });

    // stop_times step is slow and ignores the abort (like a long insertMany) — 300 ms vs a 80 ms timeout
    let releasedAt = null;
    const run = loadGtfsStatic({
      ...BUS, zipBuffer: buildBusZip({ tag: 'b' }), force: true, timeoutMs: 80,
      onStep: async step => { if (step === 'stop_times') { await sleep(300); releasedAt = Date.now(); } },
    });
    const err = run.catch(e => e);

    await sleep(150); // timeout has fired, slow step still running
    expect(isLoadInProgress('bus')).toBe(true);

    const e = await err;
    expect(e.code).toBe('LOAD_TIMEOUT');
    expect(releasedAt).not.toBeNull();
    expect(isLoadInProgress('bus')).toBe(false);

    const [, a] = await attempts();
    expect(a.outcome).toBe('failed');
    expect(a.reason).toBe('timeout after 0.08 s (at stop_times)');

    const versions = await GtfsVersion.find({ mode: 'bus' }).lean();
    expect(versions.map(v => [String(v._id), v.status])).toEqual([[first.newVersionId, 'active']]);
    expect(await GtfsStopTime.countDocuments({ version: { $ne: new mongoose.Types.ObjectId(first.newVersionId) } })).toBe(0);
  });

  test('an abort that lands just before activation never activates', async () => {
    const first = await loadGtfsStatic({ ...BUS, zipBuffer: buildBusZip({ tag: 'a' }) });
    await expect(loadGtfsStatic({
      ...BUS, zipBuffer: buildBusZip({ tag: 'c' }), force: true, timeoutMs: 60,
      // Hold the activate step until the timeout has fired
      onStep: async (step, signal) => {
        if (step === 'activate') await new Promise(r => (signal.aborted ? r() : signal.addEventListener('abort', r)));
      },
    })).rejects.toMatchObject({ code: 'LOAD_TIMEOUT' });

    const active = await GtfsVersion.find({ mode: 'bus', status: 'active' }).lean();
    expect(active.map(v => String(v._id))).toEqual([first.newVersionId]);
    expect((await attempts())[1].reason).toMatch(/\(at activate\)$/);
  });

  test('streamInsertCsv: aborting mid-file destroys the stream and rejects with the reason', async () => {
    const source = new PassThrough();
    source.write('stop_id,stop_name\n1,a\n');                  // never ends on its own
    const file = { stream: () => source };
    const controller = new AbortController();
    const p = streamInsertCsv(file, GtfsStopTime, r => r, { signal: controller.signal });
    await sleep(20);
    const reason = Object.assign(new Error('load timed out'), { code: 'LOAD_TIMEOUT' });
    controller.abort(reason);
    await expect(p).rejects.toBe(reason);
    expect(source.destroyed).toBe(true);
  });
});

describe('streamed download', () => {
  const tmpLeftovers = () => fs.readdirSync(os.tmpdir()).filter(f => f.startsWith(`gtfs-bus-${process.pid}-`));

  test('hash of the streamed download equals the hash of the same bytes (second load is skipped)', async () => {
    const zipBuffer = buildBusZip();
    axios.get.mockResolvedValueOnce(streamOf(zipBuffer));
    const res = await loadGtfsStatic({ ...BUS, apiKey: 'k' });
    expect(res.newVersionId).toBeDefined();
    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('bus-gtfs-static.zip'),
      expect.objectContaining({ responseType: 'stream', headers: { api_key: 'k' } }));

    const again = await loadGtfsStatic({ ...BUS, zipBuffer });
    expect(again.skipped).toBe(true);
    expect(tmpLeftovers()).toEqual([]);
  });

  test('429 then success → retried and activated', async () => {
    axios.get
      .mockRejectedValueOnce(httpError(429))
      .mockResolvedValueOnce(streamOf(buildBusZip()));
    const res = await loadGtfsStatic({ ...BUS, retryDelaysMs: [5, 5] });
    expect(res.newVersionId).toBeDefined();
    expect(axios.get).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('download failed (429) — retry 1/2'));
    expect((await attempts())[0].outcome).toBe('activated');
  });

  test('429 three times → failed with the reason, no temp file left behind', async () => {
    axios.get.mockRejectedValue(httpError(429));
    await expect(loadGtfsStatic({ ...BUS, retryDelaysMs: [5, 5] })).rejects.toThrow('429');
    expect(axios.get).toHaveBeenCalledTimes(3);
    const [a] = await attempts();
    expect(a).toMatchObject({ outcome: 'failed', step: 'download', reason: 'Request failed with status code 429' });
    expect(tmpLeftovers()).toEqual([]);
  });

  test('a 404 is not retried', async () => {
    axios.get.mockRejectedValue(httpError(404));
    await expect(loadGtfsStatic({ ...BUS, retryDelaysMs: [5, 5] })).rejects.toThrow('404');
    expect(axios.get).toHaveBeenCalledTimes(1);
  });
});
