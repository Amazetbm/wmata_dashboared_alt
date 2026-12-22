'use strict';

// Hourly catch-up: reload a mode whose last successful feed check is older than
// GTFS_CATCHUP_HOURS (26). Covers the daily cron being skipped while the machine sleeps.
process.env.GTFS_RAIL_SCHEDULE = 'true';
process.env.GTFS_BUS_SCHEDULE = 'true';

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const GtfsVersion = require('../../models/GtfsVersion');
const GtfsLoadAttempt = require('../../models/GtfsLoadAttempt');

jest.mock('../../lib/gtfsStatic/loader', () => ({
  loadGtfsStatic: jest.fn().mockResolvedValue({ skipped: true }),
  computeAndStoreMeta: jest.fn().mockResolvedValue(undefined),
  cleanupPreviousVersions: jest.fn().mockResolvedValue(undefined),
  activatePendingIfDue: jest.fn().mockResolvedValue({ activated: false }),
  getBusMinStopTimes: jest.fn().mockReturnValue(null),
  getLoadTimeoutMs: jest.fn().mockReturnValue(20 * 60000),
  isLoadInProgress: jest.fn().mockReturnValue(false),
}));
const mockSchedule = jest.fn();
jest.mock('node-cron', () => ({ schedule: mockSchedule }));

const { loadGtfsStatic, isLoadInProgress } = require('../../lib/gtfsStatic/loader');
const { init, runCatchUp, catchUpHours, CATCHUP_CRON } = require('../../jobs/scheduleLoader');

const NOW = new Date('2026-12-22T15:17:00Z');
const hoursAgo = h => new Date(NOW.getTime() - h * 3600e3);

let mongod;
let logSpy;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
  delete process.env.GTFS_RAIL_SCHEDULE;
  delete process.env.GTFS_BUS_SCHEDULE;
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  loadGtfsStatic.mockClear();
  isLoadInProgress.mockReturnValue(false);
  mockSchedule.mockClear();
  await GtfsVersion.deleteMany({});
  await GtfsLoadAttempt.deleteMany({});
});
afterEach(() => logSpy.mockRestore());

const activeVersion = (mode, at) => GtfsVersion.create({
  feedHash: `h-${mode}-${at.getTime()}`, feedDate: '20261216', mode, status: 'active', loadedAt: at, lastCheckedAt: at,
});

describe('runCatchUp', () => {
  test('last success 25 h ago → no reload', async () => {
    await activeVersion('rail', hoursAgo(25));
    const r = await runCatchUp('rail', { now: NOW });
    expect(r).toMatchObject({ ran: false, reason: 'recent' });
    expect(Math.round(r.ageHours)).toBe(25);
    expect(loadGtfsStatic).not.toHaveBeenCalled();
  });

  test('last success 27 h ago → non-forced reload with trigger "catchup", logged', async () => {
    await activeVersion('rail', hoursAgo(27));
    const r = await runCatchUp('rail', { now: NOW });
    expect(r).toMatchObject({ ran: true, reason: 'last successful check 27h ago (> 26h)' });
    expect(loadGtfsStatic).toHaveBeenCalledTimes(1);
    expect(loadGtfsStatic.mock.calls[0][0]).toEqual({ mode: 'rail', trigger: 'catchup' });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('rail catch-up: last successful check 27h ago (> 26h) — reloading now'));
  });

  test('a recent successful attempt counts even if the version itself is old', async () => {
    await activeVersion('bus', hoursAgo(80));
    await GtfsLoadAttempt.create({ mode: 'bus', startedAt: hoursAgo(3), outcome: 'skipped-same-hash' });
    expect((await runCatchUp('bus', { now: NOW })).ran).toBe(false);
  });

  test('failed attempts do not count as a success', async () => {
    await activeVersion('bus', hoursAgo(30));
    await GtfsLoadAttempt.create({ mode: 'bus', startedAt: hoursAgo(1), outcome: 'failed', reason: '429' });
    expect((await runCatchUp('bus', { now: NOW })).ran).toBe(true);
  });

  test('no active version → reload now', async () => {
    const r = await runCatchUp('bus', { now: NOW });
    expect(r).toMatchObject({ ran: true, reason: 'no active version' });
    expect(loadGtfsStatic).toHaveBeenCalledWith(expect.objectContaining({ mode: 'bus', trigger: 'catchup' }));
  });

  test('a load already in progress → no-op', async () => {
    isLoadInProgress.mockReturnValue(true);
    await activeVersion('rail', hoursAgo(50));
    expect(await runCatchUp('rail', { now: NOW })).toMatchObject({ ran: false, reason: 'load in progress' });
    expect(loadGtfsStatic).not.toHaveBeenCalled();
  });

  test('a failing reload is swallowed (never throws from the cron)', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    loadGtfsStatic.mockRejectedValueOnce(new Error('Request failed with status code 429'));
    await activeVersion('rail', hoursAgo(40));
    await expect(runCatchUp('rail', { now: NOW })).resolves.toMatchObject({ ran: true });
    errSpy.mockRestore();
  });

  test('threshold comes from GTFS_CATCHUP_HOURS', () => {
    expect(catchUpHours({})).toBe(26);
    expect(catchUpHours({ GTFS_CATCHUP_HOURS: '6' })).toBe(6);
    expect(catchUpHours({ GTFS_CATCHUP_HOURS: 'x' })).toBe(26);
  });
});

describe('init registers the hourly catch-up', () => {
  test('rail at :17 and bus at :47, Eastern', async () => {
    await activeVersion('rail', hoursAgo(1));
    await activeVersion('bus', hoursAgo(1));
    await init('rail', { now: NOW });
    await init('bus', { now: NOW });
    const exprs = mockSchedule.mock.calls.map(c => c[0]);
    expect(CATCHUP_CRON).toEqual({ rail: '17 * * * *', bus: '47 * * * *' });
    expect(exprs).toEqual(expect.arrayContaining(['17 * * * *', '47 * * * *']));
    const call = mockSchedule.mock.calls.find(c => c[0] === '17 * * * *');
    expect(call[2]).toEqual({ timezone: 'America/New_York' });
  });

  test('startup marks a stale running attempt of that mode as interrupted', async () => {
    await activeVersion('rail', hoursAgo(1));
    await GtfsLoadAttempt.create({ mode: 'rail', startedAt: hoursAgo(2), outcome: 'running' });
    await init('rail', { now: NOW });
    const a = await GtfsLoadAttempt.findOne({ mode: 'rail' }).lean();
    expect(a).toMatchObject({ outcome: 'failed', reason: 'interrupted (process restarted)' });
  });
});
