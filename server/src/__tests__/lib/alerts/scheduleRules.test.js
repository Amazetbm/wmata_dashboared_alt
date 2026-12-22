'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const Alert = require('../../../models/Alert');
const { createEngine } = require('../../../lib/alerts/engine');
const { loadConfig } = require('../../../lib/alerts/config');
const { createScheduleLoadFailedRule } = require('../../../lib/alerts/rules/system/scheduleLoadFailed');
const { createScheduleMatchDegradedRule } = require('../../../lib/alerts/rules/system/scheduleMatchDegraded');
const { createScheduleExpiringRule, daysUntil } = require('../../../lib/alerts/rules/system/scheduleExpiring');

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
afterEach(async () => { await Alert.deleteMany({}); });

const silent = { log: () => {}, warn: jest.fn(), error: jest.fn() };
const config = loadConfig({ ALERTS_ENABLED: 'true' });
const H = 3600 * 1000;
const T0 = new Date('2026-12-22T15:00:00Z'); // Tue 10:00 ET
const at = cycle => new Date(T0.getTime() + cycle * 30_000);
const hoursAgo = (h, from = T0) => new Date(from.getTime() - h * H);

/** Fake feedHealth: every listed feed got data `ageSec` ago. */
const feedsFresh = (ageSec = 10) => ({
  lastDataAt: () => T0,
  ageSec: () => ageSec,
});

const openAlerts = () => Alert.find({ status: 'open' }).sort({ dedupeKey: 1 }).lean();

function makeEngine(rule) {
  const notifier = { notify: jest.fn() };
  return { engine: createEngine({ rules: [rule], Alert, notifier, logger: silent }), notifier };
}

/** Run `n` cycles from `start` with a context produced per cycle. */
async function run(engine, n, ctxAt, start = 0) {
  for (let i = 0; i < n; i++) {
    const now = at(start + i);
    await engine.evaluate({ now, health: {}, ...ctxAt(now) });
  }
}

const active = (over = {}) => ({
  id: 'v1', feedDate: '20261216', feedEndDate: '20270529', feedVersion: 'fv', loadedAt: hoursAgo(5), lastCheckedAt: hoursAgo(5), ...over,
});
const attempt = (over = {}) => ({
  startedAt: hoursAgo(1), trigger: 'cron', outcome: 'activated', reason: null, step: 'done', ...over,
});

// ── system.schedule_load_failed ───────────────────────────────────────────────
describe('system.schedule_load_failed', () => {
  const rule = createScheduleLoadFailedRule(config);
  const ctx = mode => () => ({ data: { schedule: { modes: { rail: mode } } } });

  test('latest attempt failed → warning after 2 cycles, with the reason', async () => {
    const { engine, notifier } = makeEngine(rule);
    const rail = {
      active: active(), lastSuccess: attempt({ startedAt: hoursAgo(20) }),
      lastAttempt: attempt({ outcome: 'failed', reason: 'Request failed with status code 429', step: 'download' }),
    };
    await run(engine, 1, ctx(rail));
    expect(await openAlerts()).toHaveLength(0);           // openAfter 2
    await run(engine, 1, ctx(rail), 1);
    const [a] = await openAlerts();
    expect(a).toMatchObject({
      type: 'system.schedule_load_failed', mode: 'system', severity: 'warning',
      scope: { kind: 'system', id: 'schedule:rail' }, title: 'Rail schedule load failed',
    });
    expect(a.message).toContain('429');
    expect(notifier.notify).toHaveBeenCalledWith('open', expect.anything(), rule);
  });

  test('no success in > 30 h → critical; escalates an open warning', async () => {
    const { engine, notifier } = makeEngine(rule);
    const failed = attempt({ outcome: 'failed', reason: 'boom' });
    let ageH = 29;
    const ctxNow = () => ({ data: { schedule: { modes: { rail: {
      active: active({ loadedAt: hoursAgo(ageH), lastCheckedAt: hoursAgo(ageH) }),
      lastSuccess: attempt({ startedAt: hoursAgo(ageH) }), lastAttempt: failed,
    } } } } });
    await run(engine, 2, ctxNow);
    expect((await openAlerts())[0].severity).toBe('warning');

    ageH = 31;
    await run(engine, 1, ctxNow, 2);
    const [a] = await openAlerts();
    expect(a.severity).toBe('critical');
    expect(a.title).toBe('Rail schedule not refreshed in 31 h');
    expect(notifier.notify).toHaveBeenCalledWith('escalate', expect.anything(), rule);
  });

  test('resolves after 2 clean cycles once a load succeeds', async () => {
    const { engine, notifier } = makeEngine(rule);
    let rail = { active: active(), lastSuccess: attempt({ startedAt: hoursAgo(10) }), lastAttempt: attempt({ outcome: 'failed', reason: 'x' }) };
    const c = () => ({ data: { schedule: { modes: { rail } } } });
    await run(engine, 2, c);
    expect(await openAlerts()).toHaveLength(1);

    rail = { ...rail, lastAttempt: attempt({ startedAt: hoursAgo(0.1) }), lastSuccess: attempt({ startedAt: hoursAgo(0.1) }) };
    await run(engine, 1, c, 2);
    expect(await openAlerts()).toHaveLength(1);           // resolveAfter 2
    await run(engine, 1, c, 3);
    expect(await openAlerts()).toHaveLength(0);
    expect(notifier.notify).toHaveBeenCalledWith('resolve', expect.anything(), rule);
  });

  test('a short failure streak (1 cycle) never opens', async () => {
    const { engine } = makeEngine(rule);
    const failing = { active: active(), lastSuccess: attempt({ startedAt: hoursAgo(3) }), lastAttempt: attempt({ outcome: 'failed', reason: 'x' }) };
    const ok = { ...failing, lastAttempt: attempt() };
    await run(engine, 1, ctx(failing));
    await run(engine, 1, ctx(ok), 1);
    await run(engine, 1, ctx(failing), 2);
    expect(await openAlerts()).toHaveLength(0);
  });

  test('first deploy: no attempt history, recently checked active version → silent', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 3, ctx({ active: active({ lastCheckedAt: hoursAgo(2) }), lastSuccess: null, lastAttempt: null }));
    expect(await openAlerts()).toHaveLength(0);
  });

  test('first deploy with a stale active version (checked 40 h ago) → critical', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 2, ctx({ active: active({ loadedAt: hoursAgo(300), lastCheckedAt: hoursAgo(40) }), lastSuccess: null, lastAttempt: null }));
    expect((await openAlerts())[0].severity).toBe('critical');
  });

  test('never loaded: critical — but not while the first load is still running', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 3, ctx({ active: null, lastSuccess: null, lastAttempt: attempt({ outcome: 'running', startedAt: hoursAgo(0.01) }) }));
    expect(await openAlerts()).toHaveLength(0);
    await run(engine, 2, ctx({ active: null, lastSuccess: null, lastAttempt: attempt({ outcome: 'failed', reason: 'validation failed' }) }), 3);
    const [a] = await openAlerts();
    expect(a).toMatchObject({ severity: 'critical', title: 'Rail schedule has never loaded' });
    expect(a.message).toContain('validation failed');
  });

  test('a mode that is not enabled (absent from the context) is ignored', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 3, () => ({ data: { schedule: { modes: {} } } }));
    expect(await openAlerts()).toHaveLength(0);
  });
});

// ── system.schedule_match_degraded ────────────────────────────────────────────
describe('system.schedule_match_degraded', () => {
  const rule = createScheduleMatchDegradedRule(config); // openAfter 10, resolveAfter 6
  const flags = { railTripUpdates: true, busTripUpdates: true };
  const ctxWith = (match, { feeds = feedsFresh(), mode = 'rail', health = {} } = {}) => now => ({
    flags, feeds, config, health,
    data: { schedule: { modes: { [mode]: { active: active(), match: typeof match === 'function' ? match(now) : match } } } },
  });
  const rate = (r, trips = 120) => now => ({ snapshotAt: now, rate: r, matchableTrips: trips });

  test('opens only after 10 consecutive cycles below 80%', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 9, ctxWith(rate(0.5)));
    expect(await openAlerts()).toHaveLength(0);
    await run(engine, 1, ctxWith(rate(0.5)), 9);
    const [a] = await openAlerts();
    expect(a).toMatchObject({ severity: 'warning', scope: { kind: 'system', id: 'schedule_match:rail' } });
    expect(a.title).toBe('Rail schedule match rate 50% (min 80%)');
  });

  test('a recovery before 10 cycles resets the count', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 8, ctxWith(rate(0.5)));
    await run(engine, 1, ctxWith(rate(0.95)), 8);
    await run(engine, 9, ctxWith(rate(0.5)), 9);
    expect(await openAlerts()).toHaveLength(0);
  });

  test('resolves after 6 healthy cycles (hysteresis)', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 10, ctxWith(rate(0.4)));
    expect(await openAlerts()).toHaveLength(1);
    await run(engine, 5, ctxWith(rate(0.97)), 10);
    expect(await openAlerts()).toHaveLength(1);
    await run(engine, 1, ctxWith(rate(0.97)), 15);
    expect(await openAlerts()).toHaveLength(0);
  });

  test('0% is critical', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 10, ctxWith(rate(0)));
    expect((await openAlerts())[0].severity).toBe('critical');
  });

  test('ignores a low rate over too few trips (overnight noise)', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 12, ctxWith(rate(0.3, 12)));
    expect(await openAlerts()).toHaveLength(0);
  });

  test('overnight: no trips to match (poller records rate 1, 0 trips) → silent', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 20, ctxWith(now => ({ snapshotAt: now, rate: 1, matchableTrips: 0 })));
    expect(await openAlerts()).toHaveLength(0);
  });

  test('no active schedule version (rate null) → critical with the reason', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 10, ctxWith(now => ({ snapshotAt: now, rate: null, matchableTrips: 150, reason: 'no active rail schedule version' })));
    const [a] = await openAlerts();
    expect(a).toMatchObject({ severity: 'critical', title: 'Rail schedule matching unavailable' });
    expect(a.message).toContain('no active rail schedule version');
  });

  test('trip updates fresh but the match result stopped updating (> 5 min) → warning', async () => {
    const { engine } = makeEngine(rule);
    const frozen = { snapshotAt: new Date(T0.getTime() - 6 * 60000), rate: 0.99, matchableTrips: 150 };
    await run(engine, 10, ctxWith(frozen));
    const [a] = await openAlerts();
    expect(a).toMatchObject({ severity: 'warning', title: 'Rail schedule matching has stopped' });
  });

  test('stale trip-update feed → silent (feed_stale covers it)', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 12, ctxWith(rate(0.1), { feeds: feedsFresh(600) }));
    expect(await openAlerts()).toHaveLength(0);
  });

  test('trip updates disabled for the mode → silent', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 12, now => ({ ...ctxWith(rate(0.1))(now), flags: { railTripUpdates: false } }));
    expect(await openAlerts()).toHaveLength(0);
  });

  test('fires while railScheduleMatchHealthy is false — it requires no health checks', async () => {
    expect(rule.requires).toEqual([]);
    const { engine } = makeEngine(rule);
    await run(engine, 10, ctxWith(rate(0.2), { health: { railScheduleMatchHealthy: false, railScheduleHealthy: false } }));
    expect(await openAlerts()).toHaveLength(1);
  });

  test('bus uses its own scope and feed', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 10, ctxWith(rate(0.6), { mode: 'bus' }));
    expect((await openAlerts())[0].scope).toEqual({ kind: 'system', id: 'schedule_match:bus' });
  });
});

// ── system.schedule_expiring ──────────────────────────────────────────────────
describe('system.schedule_expiring', () => {
  const rule = createScheduleExpiringRule(config);
  const ctxEnd = (feedEndDate, pending = null) => () => ({
    data: { schedule: { modes: { bus: { active: active({ feedEndDate }), pending } } } },
  });
  // T0 is 2026-12-22 (ET)

  test.each([
    ['20261230', null],        // 8 days → nothing
    ['20261229', 'warning'],   // 7 days
    ['20261225', 'warning'],   // 3 days
    ['20261224', 'critical'],  // 2 days
    ['20261222', 'critical'],  // today
    ['20261220', 'critical'],  // expired
  ])('feed end %s → %s', async (end, severity) => {
    const { engine } = makeEngine(rule);
    await run(engine, 2, ctxEnd(end));
    const open = await openAlerts();
    if (!severity) expect(open).toHaveLength(0);
    else expect(open[0]).toMatchObject({ severity, scope: { kind: 'system', id: 'schedule_expiry:bus' } });
  });

  test('titles: days left, today, expired', async () => {
    const titles = [];
    for (const end of ['20261225', '20261222', '20261220']) {
      const { engine } = makeEngine(rule);
      await run(engine, 2, ctxEnd(end));
      titles.push((await openAlerts())[0].title);
      await Alert.deleteMany({});
    }
    expect(titles).toEqual([
      'Bus schedule expires in 3 days (2026-12-25)',
      'Bus schedule expires today (2026-12-22)',
      'Bus schedule expired 2026-12-20',
    ]);
  });

  test('silent when a pending version takes over by the day after the end date', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 3, ctxEnd('20261224', { feedDate: '20261225' }));
    expect(await openAlerts()).toHaveLength(0);
  });

  test('a pending version that starts too late does not silence it', async () => {
    const { engine } = makeEngine(rule);
    await run(engine, 2, ctxEnd('20261224', { feedDate: '20261228' }));
    expect(await openAlerts()).toHaveLength(1);
  });

  test('resolves after 2 cycles once a newer feed is active', async () => {
    const { engine } = makeEngine(rule);
    let end = '20261224';
    const c = () => ctxEnd(end)();
    await run(engine, 2, c);
    expect(await openAlerts()).toHaveLength(1);
    end = '20270630';
    await run(engine, 2, c, 2);
    expect(await openAlerts()).toHaveLength(0);
  });

  test('daysUntil counts Eastern calendar days across DST changes', () => {
    // 2027-03-14 is spring-forward (23 h day): 03-13 → 03-15 is still 2 days
    expect(daysUntil('20270315', new Date('2027-03-13T17:00:00Z'))).toBe(2);
    // 2026-11-01 is fall-back (25 h day)
    expect(daysUntil('20261102', new Date('2026-10-31T16:00:00Z'))).toBe(2);
    // 23:30 ET on 12-21 is still 12-21 in Eastern even though it's 12-22 UTC
    expect(daysUntil('20261222', new Date('2026-12-22T04:30:00Z'))).toBe(1);
  });
});
