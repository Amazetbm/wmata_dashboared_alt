'use strict';

/**
 * "No alerts" must not hide "alerts can't run": the engine reports which rules it suppressed
 * and why (GET /api/alerts → engine), separating rules switched off by feature flags.
 */

process.env.ALERTS_ENABLED = 'true';
const request = require('supertest');
const express = require('express');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const Alert = require('../../../models/Alert');
const { createEngine } = require('../../../lib/alerts/engine');
const { disabledChecks, CHECK_LABELS, computeHealth } = require('../../../lib/alerts/healthChecks');
const { createScheduleContextBuilder, CACHE_MS } = require('../../../lib/alerts/scheduleContext');
const alerts = require('../../../lib/alerts');
const alertRoutes = require('../../../routes/alerts');
delete process.env.ALERTS_ENABLED;

let mongod;
let logSpy;
let errSpy;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Alert.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(() => {
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  alerts._resetEngineStatus();
});
afterEach(async () => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  await Alert.deleteMany({});
});

const NOW = new Date('2026-12-22T15:00:00Z');
const silent = { log: () => {}, warn: () => {}, error: () => {} };

describe('engine: suppressedDetail', () => {
  test('lists failed checks per rule and marks flag-disabled ones', async () => {
    const rules = [
      { id: 'a.needs_match', requires: ['railScheduleMatchHealthy'], evaluate: () => [] },
      { id: 'b.needs_bus_tu', requires: ['busTripUpdatesFresh'], evaluate: () => [] },
      { id: 'c.free', requires: [], evaluate: () => [] },
    ];
    const engine = createEngine({ rules, Alert, logger: silent });
    const res = await engine.evaluate({
      now: NOW,
      health: { railScheduleMatchHealthy: false, busTripUpdatesFresh: false },
      disabledChecks: ['busTripUpdatesFresh'],
    });
    expect(res.suppressed).toEqual(['a.needs_match', 'b.needs_bus_tu']); // unchanged shape
    expect(res.suppressedDetail).toEqual([
      { ruleId: 'a.needs_match', failedChecks: ['railScheduleMatchHealthy'], disabled: false },
      { ruleId: 'b.needs_bus_tu', failedChecks: ['busTripUpdatesFresh'], disabled: true },
    ]);
  });
});

describe('healthChecks: disabledChecks', () => {
  test('flags off → those checks are disabled, not faults', () => {
    expect(disabledChecks({})).toEqual(expect.arrayContaining([
      'railTripUpdatesFresh', 'busTripUpdatesFresh', 'busFeedFresh',
      'railScheduleHealthy', 'railScheduleMatchHealthy', 'busScheduleHealthy', 'railElevatorFeedFresh',
    ]));
    expect(disabledChecks({
      railTripUpdates: true, busTripUpdates: true, railSchedule: true, busSchedule: true, elevators: true,
    })).toEqual([]);
  });

  test('every health check has a label', () => {
    const health = computeHealth({
      feeds: { ageSec: () => 0, lastDataAt: () => NOW }, flags: {}, now: NOW, config: { feedStaleSec: 180, rail: {} },
    });
    for (const key of Object.keys(health)) expect(CHECK_LABELS[key]).toEqual(expect.any(String));
  });
});

describe('getEngineStatus via runAlertCycle', () => {
  test('before any evaluation: not yet run', () => {
    expect(alerts.getEngineStatus()).toMatchObject({ enabled: true, evaluatedAt: null, suppressed: [] });
  });

  test('rail schedule enabled but no match result → schedule rules listed as suppressed, with reasons', async () => {
    await alerts.runAlertCycle({
      now: NOW, snapshotAt: NOW,
      flags: { railSchedule: true, railTripUpdates: true, elevators: true },
      data: {},
    });
    const st = alerts.getEngineStatus();
    expect(st.evaluatedAt).toBe(NOW.toISOString());
    const missed = st.suppressed.find(s => s.ruleId === 'rail.missed_trips');
    expect(missed.failedChecks).toEqual(expect.arrayContaining(['railScheduleMatchHealthy']));
    expect(missed.reasons).toEqual(expect.arrayContaining(['Rail schedule matching unhealthy']));
    // The schedule-health rules themselves are never suppressed
    expect(st.suppressed.map(s => s.ruleId)).not.toEqual(expect.arrayContaining(['system.schedule_load_failed']));
  });

  test('rules switched off by flags are reported as disabled, not suppressed', async () => {
    await alerts.runAlertCycle({ now: NOW, snapshotAt: NOW, flags: { elevators: true }, data: {} });
    const st = alerts.getEngineStatus();
    expect(st.disabled).toEqual(expect.arrayContaining(['rail.missed_trips', 'rail.line_on_time']));
    expect(st.suppressed.map(s => s.ruleId)).not.toContain('rail.missed_trips');
  });

  test('GET /api/alerts and /summary include engine status', async () => {
    await alerts.runAlertCycle({
      now: NOW, snapshotAt: NOW, flags: { railSchedule: true, railTripUpdates: true, elevators: true }, data: {},
    });
    const app = express();
    app.use('/api/alerts', alertRoutes);
    const list = await request(app).get('/api/alerts?status=open');
    expect(list.status).toBe(200);
    expect(list.body.engine.evaluatedAt).toBe(NOW.toISOString());
    expect(list.body.engine.suppressed.map(s => s.ruleId)).toContain('rail.missed_trips');
    const summary = await request(app).get('/api/alerts/summary');
    expect(summary.body.engine.suppressed.length).toBe(list.body.engine.suppressed.length);
  });
});

describe('scheduleContext', () => {
  const doc = d => ({ sort: () => ({ lean: async () => d }), lean: async () => d });
  function fakeModels() {
    const calls = { attempts: 0, versions: 0 };
    return {
      calls,
      GtfsLoadAttempt: { findOne: () => { calls.attempts++; return doc({ outcome: 'activated' }); } },
      GtfsVersion: {
        findOne: (q) => { calls.versions++; return doc(q.status === 'active' ? { _id: 'v1', feedDate: '20261216', meta: { serviceDateRange: { end: '20270529' } } } : null); },
      },
    };
  }

  test('only enabled modes; feedEndDate falls back to the service range; match passed through', async () => {
    const m = fakeModels();
    const build = createScheduleContextBuilder({ ...m, successOutcomes: ['activated'] });
    const ctx = await build({ flags: { railSchedule: true }, now: NOW, scheduleMatch: { rail: { rate: 0.9 } } });
    expect(Object.keys(ctx.modes)).toEqual(['rail']);
    expect(ctx.modes.rail.active.feedEndDate).toBe('20270529');
    expect(ctx.modes.rail.match).toEqual({ rate: 0.9 });
  });

  test('DB reads are cached for 60 s; the live match result is not', async () => {
    const m = fakeModels();
    const build = createScheduleContextBuilder({ ...m, successOutcomes: ['activated'] });
    await build({ flags: { busSchedule: true }, now: NOW });
    const after1 = { ...m.calls };
    const ctx = await build({ flags: { busSchedule: true }, now: new Date(NOW.getTime() + 30000), scheduleMatch: { bus: { rate: 0.5 } } });
    expect(m.calls).toEqual(after1);
    expect(ctx.modes.bus.match).toEqual({ rate: 0.5 });
    await build({ flags: { busSchedule: true }, now: new Date(NOW.getTime() + CACHE_MS) });
    expect(m.calls.attempts).toBeGreaterThan(after1.attempts);
  });
});
