'use strict';
const { computeHealth, enabledFeeds } = require('../../../lib/alerts/healthChecks');
const { createFeedHealth } = require('../../../lib/alerts/feedHealth');
const { loadConfig } = require('../../../lib/alerts/config');

const NOW = new Date('2026-12-02T17:00:00Z');
const config = loadConfig({ ALERT_FEED_STALE_SEC: '180' });
const ago = sec => new Date(NOW.getTime() - sec * 1000);

function feedsWith(ages) {
  const f = createFeedHealth(ago(3600));
  for (const [k, s] of Object.entries(ages)) f.record(k, { fetchedAt: ago(s) });
  return f;
}

describe('enabledFeeds', () => {
  test('train positions always, others by flag', () => {
    expect(enabledFeeds({})).toEqual(['trainPositions']);
    expect(enabledFeeds({ busTripUpdates: true, railVehiclePositions: true }))
      .toEqual(['trainPositions', 'busTripUpdates', 'railVehiclePositions']);
  });
});

describe('computeHealth', () => {
  test('railFeedFresh needs train positions, plus rail TU only when enabled', () => {
    const feeds = feedsWith({ trainPositions: 10, railTripUpdates: 999 });
    expect(computeHealth({ feeds, flags: {}, now: NOW, config }).railFeedFresh).toBe(true);
    expect(computeHealth({ feeds, flags: { railTripUpdates: true }, now: NOW, config }).railFeedFresh).toBe(false);
  });

  test('busFeedFresh is false when no bus feed is enabled', () => {
    const feeds = feedsWith({});
    expect(computeHealth({ feeds, flags: {}, now: NOW, config }).busFeedFresh).toBe(false);
  });

  test('busFeedFresh requires every enabled bus feed to be fresh', () => {
    const feeds = feedsWith({ busVehiclePositions: 10, busTripUpdates: 500 });
    expect(computeHealth({ feeds, flags: { busVehiclePositions: true }, now: NOW, config }).busFeedFresh).toBe(true);
    expect(computeHealth({ feeds, flags: { busVehiclePositions: true, busTripUpdates: true }, now: NOW, config }).busFeedFresh).toBe(false);
  });

  test('trip update freshness is false when the feed is disabled', () => {
    const feeds = feedsWith({ railTripUpdates: 10, busTripUpdates: 10 });
    const h = computeHealth({ feeds, flags: {}, now: NOW, config });
    expect(h.railTripUpdatesFresh).toBe(false);
    expect(h.busTripUpdatesFresh).toBe(false);
    const h2 = computeHealth({ feeds, flags: { railTripUpdates: true, busTripUpdates: true }, now: NOW, config });
    expect(h2.railTripUpdatesFresh).toBe(true);
    expect(h2.busTripUpdatesFresh).toBe(true);
  });

  test('schedule health needs the flag and a loaded schedule', () => {
    const feeds = feedsWith({});
    expect(computeHealth({ feeds, flags: { railSchedule: true }, now: NOW, config, scheduleLoaded: { rail: false } }).railScheduleHealthy).toBe(false);
    expect(computeHealth({ feeds, flags: { railSchedule: true }, now: NOW, config, scheduleLoaded: { rail: true } }).railScheduleHealthy).toBe(true);
    expect(computeHealth({ feeds, flags: {}, now: NOW, config, scheduleLoaded: { bus: true } }).busScheduleHealthy).toBe(false);
  });
});
