'use strict';
const feedStale = require('../../../lib/alerts/rules/system/feedStale');
const { createFeedHealth } = require('../../../lib/alerts/feedHealth');
const { loadConfig } = require('../../../lib/alerts/config');

const config = loadConfig({ ALERT_FEED_STALE_SEC: '180' });
const NOON_ET = new Date('2026-12-02T17:00:00Z');  // 12:00 EST
const TWO_AM_ET = new Date('2026-12-03T07:00:00Z'); // 02:00 EST
const ALL_FLAGS = {
  railTripUpdates: true, busTripUpdates: true, railVehiclePositions: true, busVehiclePositions: true,
};

function ago(now, sec) { return new Date(now.getTime() - sec * 1000); }

function healthWithAges(now, ages, startedAt = ago(now, 3600)) {
  const feeds = createFeedHealth(startedAt);
  for (const [feed, sec] of Object.entries(ages)) feeds.record(feed, { fetchedAt: ago(now, sec) });
  return feeds;
}

describe('system.feed_stale', () => {
  test('rule metadata', () => {
    expect(feedStale).toMatchObject({ id: 'system.feed_stale', openAfter: 2, resolveAfter: 3, requires: [] });
  });

  test('no findings when every enabled feed is fresh', () => {
    const feeds = healthWithAges(NOON_ET, {
      trainPositions: 30, railTripUpdates: 30, busTripUpdates: 60, railVehiclePositions: 30, busVehiclePositions: 30,
    });
    expect(feedStale.evaluate({ now: NOON_ET, feeds, flags: ALL_FLAGS, config })).toEqual([]);
  });

  test('emits a warning per stale feed with details', () => {
    const feeds = healthWithAges(NOON_ET, {
      trainPositions: 400, railTripUpdates: 30, busTripUpdates: 181, railVehiclePositions: 30, busVehiclePositions: 30,
    });
    const out = feedStale.evaluate({ now: NOON_ET, feeds, flags: ALL_FLAGS, config });
    expect(out.map(f => f.scope.id).sort()).toEqual(['busTripUpdates', 'trainPositions']);
    const tp = out.find(f => f.scope.id === 'trainPositions');
    expect(tp).toMatchObject({
      type: 'system.feed_stale', mode: 'system', severity: 'warning',
      scope: { kind: 'system', id: 'trainPositions' },
      details: { feed: 'trainPositions', ageSec: 400, thresholdSec: 180, lastDataAt: ago(NOON_ET, 400).toISOString() },
    });
  });

  test('prefers the feed header timestamp over fetch time', () => {
    const feeds = createFeedHealth(ago(NOON_ET, 3600));
    feeds.record('railTripUpdates', { fetchedAt: ago(NOON_ET, 10), feedTimestamp: ago(NOON_ET, 500) });
    feeds.record('trainPositions', { fetchedAt: ago(NOON_ET, 10) });
    const out = feedStale.evaluate({ now: NOON_ET, feeds, flags: { railTripUpdates: true }, config });
    expect(out.map(f => f.scope.id)).toEqual(['railTripUpdates']);
  });

  test('ignores disabled feeds; train positions are always checked', () => {
    const feeds = healthWithAges(NOON_ET, { trainPositions: 600 });
    const out = feedStale.evaluate({ now: NOON_ET, feeds, flags: {}, config });
    expect(out.map(f => f.scope.id)).toEqual(['trainPositions']);
  });

  test('a feed with no data yet is measured from startup', () => {
    const fresh = createFeedHealth(ago(NOON_ET, 60));
    expect(feedStale.evaluate({ now: NOON_ET, feeds: fresh, flags: {}, config })).toEqual([]);
    const old = createFeedHealth(ago(NOON_ET, 600));
    const out = feedStale.evaluate({ now: NOON_ET, feeds: old, flags: {}, config });
    expect(out).toHaveLength(1);
    expect(out[0].details.lastDataAt).toBeNull();
  });

  test('quiet outside service hours', () => {
    const feeds = healthWithAges(TWO_AM_ET, { trainPositions: 3600 });
    expect(feedStale.evaluate({ now: TWO_AM_ET, feeds, flags: {}, config })).toEqual([]);
  });

  test('alerts again at 05:00 ET, including on the spring-forward day', () => {
    const fiveAmEdt = new Date('2026-03-08T09:00:00Z');
    const feeds = healthWithAges(fiveAmEdt, { trainPositions: 3600 });
    expect(feedStale.evaluate({ now: fiveAmEdt, feeds, flags: {}, config })).toHaveLength(1);
    const fourAmEdt = new Date('2026-03-08T08:00:00Z');
    expect(feedStale.evaluate({ now: fourAmEdt, feeds, flags: {}, config })).toEqual([]);
  });

  test('respects a custom ALERT_FEED_STALE_SEC', () => {
    const cfg = loadConfig({ ALERT_FEED_STALE_SEC: '1' });
    const feeds = healthWithAges(NOON_ET, { trainPositions: 5 });
    expect(feedStale.evaluate({ now: NOON_ET, feeds, flags: {}, config: cfg })).toHaveLength(1);
  });
});

describe('system.feed_stale through the engine', () => {
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const mongoose = require('mongoose');
  const Alert = require('../../../models/Alert');
  const { createEngine } = require('../../../lib/alerts/engine');
  let mongod;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await Alert.init();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  test('opens after 2 stale cycles and resolves after 3 fresh cycles', async () => {
    const feeds = createFeedHealth(ago(NOON_ET, 3600));
    const engine = createEngine({ rules: [feedStale], Alert, notifier: null, logger: { error() {}, warn() {} } });
    const ctx = i => ({ now: new Date(NOON_ET.getTime() + i * 30_000), feeds, flags: {}, config, health: {} });

    feeds.record('trainPositions', { fetchedAt: ago(NOON_ET, 1000) });
    await engine.evaluate(ctx(0));
    expect(await Alert.countDocuments()).toBe(0);
    await engine.evaluate(ctx(1));
    expect(await Alert.countDocuments({ status: 'open', dedupeKey: 'system.feed_stale:system:trainPositions' })).toBe(1);

    for (let i = 2; i < 5; i++) {
      feeds.record('trainPositions', { fetchedAt: ctx(i).now });
      await engine.evaluate(ctx(i));
    }
    expect((await Alert.findOne().lean()).status).toBe('resolved');
  });
});
