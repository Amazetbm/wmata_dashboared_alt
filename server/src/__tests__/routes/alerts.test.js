'use strict';
const request = require('supertest');
const express = require('express');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

process.env.ALERTS_ENABLED = 'true';
const alertRoutes = require('../../routes/alerts');
const Alert = require('../../models/Alert');
delete process.env.ALERTS_ENABLED;

function makeApp(router = alertRoutes) {
  const app = express();
  app.use('/api/alerts', router);
  return app;
}

let mongod;
const app = makeApp();

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Alert.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
afterEach(async () => {
  await Alert.deleteMany({});
});

const T = iso => new Date(iso);
function doc(overrides = {}) {
  const n = Math.random().toString(36).slice(2);
  return {
    type: 'system.feed_stale', mode: 'system', scope: { kind: 'system', id: n },
    severity: 'warning', peakSeverity: 'warning', status: 'open',
    title: `t-${n}`, message: 'm', details: {}, ruleId: 'system.feed_stale',
    firstSeenAt: T('2026-12-02T12:00:00Z'), lastSeenAt: T('2026-12-02T12:05:00Z'),
    resolvedAt: null, count: 2, dedupeKey: `k-${n}`,
    ...overrides,
  };
}

describe('ALERTS_ENABLED off', () => {
  test('every endpoint returns 503', async () => {
    let offRouter;
    jest.isolateModules(() => { offRouter = require('../../routes/alerts'); });
    const off = makeApp(offRouter);
    for (const path of ['/api/alerts', '/api/alerts/summary', '/api/alerts/6560f0f0f0f0f0f0f0f0f0f0']) {
      const res = await request(off).get(path);
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/ALERTS_ENABLED/);
    }
  });
});

describe('GET /api/alerts — validation', () => {
  test.each([
    ['status=bogus', /status/],
    ['mode=tram', /mode/],
    ['severity=urgent', /severity/],
    ['from=nope', /ISO/],
    ['from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z', /before/],
    ['page=0', /page/],
    ['limit=500', /limit/],
    ['limit=abc', /limit/],
  ])('%s → 400', async (qs, msg) => {
    const res = await request(app).get(`/api/alerts?${qs}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(msg);
  });
});

describe('GET /api/alerts', () => {
  test('filters by status, mode and severity, newest first', async () => {
    await Alert.create([
      doc({ title: 'old',  firstSeenAt: T('2026-12-02T10:00:00Z') }),
      doc({ title: 'new',  firstSeenAt: T('2026-12-02T11:00:00Z') }),
      doc({ title: 'rail', mode: 'rail', scope: { kind: 'line', id: 'RD' }, severity: 'critical', peakSeverity: 'critical' }),
      doc({ title: 'done', status: 'resolved', resolvedAt: T('2026-12-02T13:00:00Z') }),
    ]);

    let res = await request(app).get('/api/alerts?status=open&mode=system');
    expect(res.status).toBe(200);
    expect(res.body.alerts.map(a => a.title)).toEqual(['new', 'old']);
    expect(res.body).toMatchObject({ page: 1, limit: 50, total: 2 });

    res = await request(app).get('/api/alerts?severity=critical');
    expect(res.body.alerts.map(a => a.title)).toEqual(['rail']);

    res = await request(app).get('/api/alerts?status=resolved');
    expect(res.body.alerts.map(a => a.title)).toEqual(['done']);
  });

  test('paginates', async () => {
    const docs = [];
    for (let i = 0; i < 5; i++) docs.push(doc({ title: `a${i}`, firstSeenAt: new Date(Date.UTC(2026, 11, 2, i)) }));
    await Alert.create(docs);
    const p1 = await request(app).get('/api/alerts?limit=2&page=1');
    const p3 = await request(app).get('/api/alerts?limit=2&page=3');
    expect(p1.body.alerts.map(a => a.title)).toEqual(['a4', 'a3']);
    expect(p3.body.alerts.map(a => a.title)).toEqual(['a0']);
    expect(p3.body.total).toBe(5);
  });

  test('from/to match alerts active during the range', async () => {
    await Alert.create([
      doc({ title: 'before', status: 'resolved', firstSeenAt: T('2026-12-01T01:00:00Z'), resolvedAt: T('2026-12-01T02:00:00Z') }),
      doc({ title: 'overlap', status: 'resolved', firstSeenAt: T('2026-12-01T23:00:00Z'), resolvedAt: T('2026-12-02T01:00:00Z') }),
      doc({ title: 'still-open', firstSeenAt: T('2026-11-30T00:00:00Z') }),
      doc({ title: 'after', firstSeenAt: T('2026-12-03T00:00:00Z') }),
    ]);
    const res = await request(app).get('/api/alerts?from=2026-12-02T00:00:00Z&to=2026-12-02T23:59:59Z');
    expect(res.body.alerts.map(a => a.title).sort()).toEqual(['overlap', 'still-open']);
  });
});

describe('GET /api/alerts/summary', () => {
  test('counts open alerts by mode and severity', async () => {
    await Alert.create([
      doc(),
      doc({ mode: 'rail', severity: 'critical', peakSeverity: 'critical' }),
      doc({ mode: 'rail', severity: 'info', peakSeverity: 'info' }),
      doc({ status: 'resolved', resolvedAt: new Date(), severity: 'critical' }),
    ]);
    const res = await request(app).get('/api/alerts/summary');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.highestSeverity).toBe('critical');
    expect(res.body.byMode.rail).toEqual({ info: 1, warning: 0, critical: 1, total: 2 });
    expect(res.body.byMode.system).toEqual({ info: 0, warning: 1, critical: 0, total: 1 });
    expect(res.body.byMode.bus.total).toBe(0);
  });

  test('empty → total 0, highestSeverity null', async () => {
    const res = await request(app).get('/api/alerts/summary');
    expect(res.body).toMatchObject({ total: 0, highestSeverity: null });
  });
});

describe('GET /api/alerts/:id', () => {
  test('returns the alert', async () => {
    const a = await Alert.create(doc({ title: 'one' }));
    const res = await request(app).get(`/api/alerts/${a._id}`);
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('one');
  });
  test('400 for a malformed id, 404 for an unknown one', async () => {
    expect((await request(app).get('/api/alerts/not-an-id')).status).toBe(400);
    expect((await request(app).get('/api/alerts/6560f0f0f0f0f0f0f0f0f0f0')).status).toBe(404);
  });
});
