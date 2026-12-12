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

  describe('railScheduleMatchHealthy', () => {
    const flags = { railSchedule: true };
    const loaded = { rail: true };
    const match = (ageSec, coverageRate) => ({ snapshotAt: ago(ageSec), coverageRate });
    const check = (m, extra = {}) => computeHealth({
      feeds: feedsWith({}), flags, now: NOW, config, scheduleLoaded: loaded, railScheduleMatch: m, ...extra,
    }).railScheduleMatchHealthy;

    test('healthy when the latest result is fresh and matched ≥ 80%', () => {
      expect(check(match(30, 0.95))).toBe(true);
      expect(check(match(30, 0.80))).toBe(true);
    });
    test('unhealthy when degraded (< 0.80)', () => {
      expect(check(match(30, 0.79))).toBe(false);
      expect(check(match(30, 0))).toBe(false);
    });
    test('unhealthy when stale (> 180 s) or missing', () => {
      expect(check(match(181, 1))).toBe(false);
      expect(check(null)).toBe(false);
    });
    test('unhealthy when the schedule is not loaded', () => {
      expect(check(match(30, 1), { scheduleLoaded: { rail: false } })).toBe(false);
    });
    test('thresholds come from config', () => {
      const strict = loadConfig({ ALERT_RAIL_MATCH_MIN_RATE: '0.99', ALERT_RAIL_MATCH_MAX_AGE_SEC: '60' });
      const h = m => computeHealth({ feeds: feedsWith({}), flags, now: NOW, config: strict, scheduleLoaded: loaded, railScheduleMatch: m });
      expect(h(match(30, 0.95)).railScheduleMatchHealthy).toBe(false);
      expect(h(match(90, 1)).railScheduleMatchHealthy).toBe(false);
      expect(h(match(30, 1)).railScheduleMatchHealthy).toBe(true);
    });
  });

  test('railElevatorFeedFresh needs real elevator data, not just a recent boot', () => {
    const flags = { elevators: true };
    expect(computeHealth({ feeds: feedsWith({}), flags, now: NOW, config }).railElevatorFeedFresh).toBe(false);
    expect(computeHealth({ feeds: feedsWith({ elevatorIncidents: 30 }), flags, now: NOW, config }).railElevatorFeedFresh).toBe(true);
    expect(computeHealth({ feeds: feedsWith({ elevatorIncidents: 400 }), flags, now: NOW, config }).railElevatorFeedFresh).toBe(false);
    expect(enabledFeeds({ elevators: true })).toContain('elevatorIncidents');
  });

  test('schedule health needs the flag and a loaded schedule', () => {
    const feeds = feedsWith({});
    expect(computeHealth({ feeds, flags: { railSchedule: true }, now: NOW, config, scheduleLoaded: { rail: false } }).railScheduleHealthy).toBe(false);
    expect(computeHealth({ feeds, flags: { railSchedule: true }, now: NOW, config, scheduleLoaded: { rail: true } }).railScheduleHealthy).toBe(true);
    expect(computeHealth({ feeds, flags: {}, now: NOW, config, scheduleLoaded: { bus: true } }).busScheduleHealthy).toBe(false);
  });
});
