'use strict';

// Set env vars before any requires so module-level constants pick them up
process.env.GTFS_RAIL_SCHEDULE = 'true';

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

const GtfsVersion = require('../../models/GtfsVersion');

// Mock the loader so loadGtfsStatic never makes real HTTP calls
jest.mock('../../lib/gtfsStatic/loader', () => ({
  loadGtfsStatic: jest.fn().mockResolvedValue({ skipped: false, newVersionId: 'mock-id' }),
  computeAndStoreMeta: jest.fn().mockResolvedValue(undefined),
  cleanupPreviousVersions: jest.fn().mockResolvedValue(undefined),
  activatePendingIfDue: jest.fn().mockResolvedValue({ activated: false }),
  getBusMinStopTimes: jest.fn().mockReturnValue(600000),
  getLoadTimeoutMs: jest.fn().mockReturnValue(20 * 60000),
  isLoadInProgress: jest.fn().mockReturnValue(false),
}));

// Mock node-cron so scheduling doesn't actually fire
jest.mock('node-cron', () => ({
  schedule: jest.fn(),
}));

// Require module + mock references once — same instance across all tests
const { loadGtfsStatic, cleanupPreviousVersions, activatePendingIfDue } = require('../../lib/gtfsStatic/loader');
const cron = require('node-cron');
const { init } = require('../../jobs/scheduleLoader');

let mongod;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  delete process.env.GTFS_RAIL_SCHEDULE;
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  // Clear collection and reset mock call counts between tests
  const db = mongoose.connection.db;
  const collections = await db.listCollections().toArray();
  for (const c of collections) await db.dropCollection(c.name).catch(() => {});
  jest.clearAllMocks();
});

describe('scheduleLoader init()', () => {
  it('loads immediately when no active version exists', async () => {
    await init();
    // runLoad() is fire-and-forget; flush microtask queue
    await new Promise(r => setImmediate(r));

    expect(loadGtfsStatic).toHaveBeenCalledTimes(1);
  });

  it('defers to 3 AM cron when an active version already exists', async () => {
    await GtfsVersion.create({
      feedHash: 'existing-hash',
      feedDate: '20261027',
      status: 'active',
      loadedAt: new Date(),
    });

    await init();
    await new Promise(r => setImmediate(r));

    expect(loadGtfsStatic).not.toHaveBeenCalled();
  });

  it('checks for a newer feed at startup when the active version was last checked > 24h ago', async () => {
    const now = new Date('2026-12-11T21:00:00Z');
    await GtfsVersion.create({
      feedHash: 'old-hash', feedDate: '20261110', status: 'active',
      loadedAt: new Date('2026-11-16T20:00:00Z'),   // ~25 days before now, never re-checked
    });

    await init('rail', { now });
    await new Promise(r => setImmediate(r));

    expect(loadGtfsStatic).toHaveBeenCalledTimes(1);
    // Non-forced: an unchanged upstream feed is skipped by the hash check
    expect(loadGtfsStatic).toHaveBeenCalledWith(expect.not.objectContaining({ force: true }));
  });

  it('defers when the active version is old but was checked recently', async () => {
    const now = new Date('2026-12-11T21:00:00Z');
    await GtfsVersion.create({
      feedHash: 'old-hash', feedDate: '20261110', status: 'active',
      loadedAt: new Date('2026-11-16T20:00:00Z'),
      lastCheckedAt: new Date('2026-12-11T08:00:00Z'), // 13h ago
    });

    await init('rail', { now });
    await new Promise(r => setImmediate(r));

    expect(loadGtfsStatic).not.toHaveBeenCalled();
  });

  it('honours GTFS_STALE_CHECK_HOURS', async () => {
    const now = new Date('2026-12-11T21:00:00Z');
    await GtfsVersion.create({
      feedHash: 'old-hash', feedDate: '20261110', status: 'active',
      loadedAt: new Date('2026-12-11T08:00:00Z'), // 13h ago
    });
    process.env.GTFS_STALE_CHECK_HOURS = '6';
    try {
      await init('rail', { now });
      await new Promise(r => setImmediate(r));
    } finally {
      delete process.env.GTFS_STALE_CHECK_HOURS;
    }
    expect(loadGtfsStatic).toHaveBeenCalledTimes(1);
  });

  it('calls cleanupPreviousVersions on init', async () => {
    await init();
    expect(cleanupPreviousVersions).toHaveBeenCalled();
  });

  it('rail has no pending activation: no minute cron, no activation check, no bus threshold', async () => {
    await init('rail');
    await new Promise(r => setImmediate(r));

    expect(cron.schedule.mock.calls.find(c => c[0] === '* * * * *')).toBeUndefined();
    expect(activatePendingIfDue).not.toHaveBeenCalled();
    expect(loadGtfsStatic).toHaveBeenCalledWith(expect.not.objectContaining({ minStopTimeCount: expect.anything() }));
  });

  it('migrates existing docs without mode field to mode=rail on init(rail)', async () => {
    // Insert directly via collection to bypass Mongoose schema defaults (simulates old doc)
    const col = mongoose.connection.collection('gtfsversions');
    const { insertedId } = await col.insertOne({
      feedHash: 'no-mode-legacy-hash',
      feedDate: '20261001',
      status: 'active',
      loadedAt: new Date(),
      // intentionally no mode field
    });

    // Verify the doc has no mode
    const before = await col.findOne({ _id: insertedId });
    expect(before.mode).toBeUndefined();

    await init('rail');
    await new Promise(r => setImmediate(r));

    const after = await col.findOne({ _id: insertedId });
    expect(after.mode).toBe('rail');
  });
});
