'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const Alert = require('../../../models/Alert');
const { createEngine } = require('../../../lib/alerts/engine');

let mongod;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Alert.init(); // build the partial unique index
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await Alert.deleteMany({});
});

const silent = { log: () => {}, warn: jest.fn(), error: jest.fn() };
const T0 = new Date('2026-12-02T15:00:00Z');
const at = cycle => new Date(T0.getTime() + cycle * 30_000);

function finding(overrides = {}) {
  return {
    type: 'test.cond',
    mode: 'rail',
    scope: { kind: 'line', id: 'RD' },
    severity: 'warning',
    title: 'Red Line problem',
    message: 'something is off',
    details: { n: 1 },
    ...overrides,
  };
}

/** A rule whose findings are driven by a mutable `current` array. */
function controllableRule(overrides = {}) {
  const rule = {
    id: 'test.cond',
    current: [],
    evaluate: jest.fn(() => rule.current),
    ...overrides,
  };
  return rule;
}

function makeEngine(rules, notifier = { notify: jest.fn() }) {
  return { engine: createEngine({ rules, Alert, notifier, logger: silent }), notifier };
}

async function run(engine, cycles, startCycle = 0, health = {}) {
  for (let i = 0; i < cycles; i++) {
    await engine.evaluate({ now: at(startCycle + i), health });
  }
}

describe('alert engine — hysteresis', () => {
  test('opens only after openAfter consecutive evaluations (default 2)', async () => {
    const rule = controllableRule();
    const { engine, notifier } = makeEngine([rule]);
    rule.current = [finding()];

    await run(engine, 1);
    expect(await Alert.countDocuments()).toBe(0);

    await run(engine, 1, 1);
    const alerts = await Alert.find().lean();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      status: 'open', severity: 'warning', count: 2,
      dedupeKey: 'test.cond:line:RD', ruleId: 'test.cond',
    });
    expect(alerts[0].firstSeenAt).toEqual(at(1));
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    expect(notifier.notify.mock.calls[0][0]).toBe('open');
  });

  test('a single clear cycle breaks the pending streak', async () => {
    const rule = controllableRule({ openAfter: 3 });
    const { engine } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 2);
    rule.current = [];
    await run(engine, 1, 2);
    rule.current = [finding()];
    await run(engine, 2, 3);
    expect(await Alert.countDocuments()).toBe(0);
    await run(engine, 1, 5);
    expect(await Alert.countDocuments()).toBe(1);
  });

  test('resolves only after resolveAfter consecutive clear evaluations (default 3)', async () => {
    const rule = controllableRule();
    const { engine, notifier } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 2);

    rule.current = [];
    await run(engine, 2, 2);
    expect((await Alert.findOne().lean()).status).toBe('open');

    await run(engine, 1, 4);
    const a = await Alert.findOne().lean();
    expect(a.status).toBe('resolved');
    expect(a.resolvedAt).toEqual(at(4));
    expect(notifier.notify.mock.calls.map(c => c[0])).toEqual(['open', 'resolve']);
  });

  test('a reappearing condition resets the clear counter', async () => {
    const rule = controllableRule();
    const { engine } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 2);
    rule.current = [];
    await run(engine, 2, 2);
    rule.current = [finding()];
    await run(engine, 1, 4);
    rule.current = [];
    await run(engine, 2, 5);
    expect((await Alert.findOne().lean()).status).toBe('open');
  });
});

describe('alert engine — updates', () => {
  test('updates lastSeenAt, count, message and details while open', async () => {
    const rule = controllableRule();
    const { engine } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 2);
    rule.current = [finding({ message: 'worse now', details: { n: 5 } })];
    await run(engine, 1, 2);
    const a = await Alert.findOne().lean();
    expect(a.count).toBe(3);
    expect(a.lastSeenAt).toEqual(at(2));
    expect(a.firstSeenAt).toEqual(at(1));
    expect(a.message).toBe('worse now');
    expect(a.details).toEqual({ n: 5 });
  });

  test('escalation updates severity/peakSeverity and notifies; de-escalation does not notify', async () => {
    const rule = controllableRule();
    const { engine, notifier } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 2);

    rule.current = [finding({ severity: 'critical' })];
    await run(engine, 1, 2);
    let a = await Alert.findOne().lean();
    expect(a.severity).toBe('critical');
    expect(a.peakSeverity).toBe('critical');
    expect(notifier.notify.mock.calls.map(c => c[0])).toEqual(['open', 'escalate']);

    rule.current = [finding({ severity: 'info' })];
    await run(engine, 1, 3);
    a = await Alert.findOne().lean();
    expect(a.severity).toBe('info');
    expect(a.peakSeverity).toBe('critical');
    expect(notifier.notify).toHaveBeenCalledTimes(2);
  });

  test('one open alert per dedupeKey, even with duplicate findings in one cycle', async () => {
    const rule = controllableRule();
    const { engine } = makeEngine([rule]);
    rule.current = [finding(), finding({ title: 'dup' })];
    await run(engine, 5);
    expect(await Alert.countDocuments({ status: 'open' })).toBe(1);
  });

  test('database rejects a second open alert with the same dedupeKey', async () => {
    const base = {
      type: 't', mode: 'rail', scope: { kind: 'line', id: 'RD' }, severity: 'info', peakSeverity: 'info',
      title: 'x', ruleId: 'r', firstSeenAt: T0, lastSeenAt: T0, dedupeKey: 'k',
    };
    await Alert.create(base);
    await expect(Alert.create(base)).rejects.toMatchObject({ code: 11000 });
    // A resolved alert with the same key is allowed
    await Alert.create({ ...base, status: 'resolved', resolvedAt: T0 });
    expect(await Alert.countDocuments({ dedupeKey: 'k' })).toBe(2);
  });

  test('a new occurrence after resolve opens a fresh alert', async () => {
    const rule = controllableRule({ resolveAfter: 1 });
    const { engine } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 2);
    rule.current = [];
    await run(engine, 1, 2);
    rule.current = [finding()];
    await run(engine, 2, 3);
    expect(await Alert.countDocuments({ status: 'resolved' })).toBe(1);
    expect(await Alert.countDocuments({ status: 'open' })).toBe(1);
  });

  test('explicit dedupeKey on a finding is honoured', async () => {
    const rule = controllableRule({ openAfter: 1 });
    const { engine } = makeEngine([rule]);
    rule.current = [finding({ dedupeKey: 'custom-key' })];
    await run(engine, 1);
    expect((await Alert.findOne().lean()).dedupeKey).toBe('custom-key');
  });
});

describe('alert engine — suppression', () => {
  test('a failing required check skips the rule and keeps open alerts without resolving', async () => {
    const rule = controllableRule({ requires: ['railFeedFresh'] });
    const { engine, notifier } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 2, 0, { railFeedFresh: true });
    expect(await Alert.countDocuments({ status: 'open' })).toBe(1);

    rule.current = [];
    rule.evaluate.mockClear();
    const res = await engine.evaluate({ now: at(2), health: { railFeedFresh: false } });
    expect(res.suppressed).toEqual(['test.cond']);
    await run(engine, 5, 3, { railFeedFresh: false });
    expect(rule.evaluate).not.toHaveBeenCalled();
    const a = await Alert.findOne().lean();
    expect(a.status).toBe('open');
    expect(a.count).toBe(2);
    expect(notifier.notify).toHaveBeenCalledTimes(1);

    // Once healthy again, normal resolution resumes
    await run(engine, 3, 8, { railFeedFresh: true });
    expect((await Alert.findOne().lean()).status).toBe('resolved');
  });

  test('suppression does not disturb the pending streak', async () => {
    const rule = controllableRule({ requires: ['busFeedFresh'] });
    const { engine } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 1, 0, { busFeedFresh: true });
    await run(engine, 3, 1, { busFeedFresh: false });
    await run(engine, 1, 4, { busFeedFresh: true });
    expect(await Alert.countDocuments({ status: 'open' })).toBe(1);
  });
});

describe('alert engine — robustness', () => {
  test('a restarted engine updates existing open alerts instead of duplicating', async () => {
    const rule = controllableRule();
    const first = makeEngine([rule]).engine;
    rule.current = [finding()];
    await run(first, 2);

    const { engine: second, notifier } = makeEngine([rule]);
    await second.init();
    await run(second, 1, 2);
    const alerts = await Alert.find().lean();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].count).toBe(3);
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  test('a restarted engine still resolves pre-existing open alerts after resolveAfter', async () => {
    const rule = controllableRule();
    rule.current = [finding()];
    await run(makeEngine([rule]).engine, 2);

    const { engine: second } = makeEngine([rule]);
    await second.init();
    rule.current = [];
    await run(second, 3, 2);
    expect((await Alert.findOne().lean()).status).toBe('resolved');
  });

  test('E11000 on insert falls back to updating the existing open alert', async () => {
    const rule = controllableRule({ openAfter: 1 });
    const { engine } = makeEngine([rule]);
    // Simulate a writer that inserts between our read and our insert
    const realFind = Alert.find.bind(Alert);
    const spy = jest.spyOn(Alert, 'find').mockImplementationOnce(q => {
      const p = realFind(q);
      return { lean: async () => {
        const res = await p.lean();
        await Alert.create({
          type: 'test.cond', mode: 'rail', scope: { kind: 'line', id: 'RD' }, severity: 'warning',
          peakSeverity: 'warning', title: 'x', ruleId: 'test.cond', firstSeenAt: T0, lastSeenAt: T0,
          dedupeKey: 'test.cond:line:RD',
        });
        return res;
      } };
    });
    rule.current = [finding()];
    await run(engine, 1);
    spy.mockRestore();
    const alerts = await Alert.find().lean();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].count).toBe(2);
  });

  test('a rule that throws does not stop other rules', async () => {
    const bad = { id: 'bad', evaluate: () => { throw new Error('boom'); } };
    const good = controllableRule({ id: 'good', openAfter: 1 });
    good.current = [finding({ type: 'good' })];
    const { engine } = makeEngine([bad, good]);
    const res = await engine.evaluate({ now: at(0), health: {} });
    expect(res.errors).toEqual(['bad']);
    expect(await Alert.countDocuments({ ruleId: 'good' })).toBe(1);
    expect(silent.error).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  test('a throwing rule leaves its open alerts open', async () => {
    const rule = controllableRule();
    const { engine } = makeEngine([rule]);
    rule.current = [finding()];
    await run(engine, 2);
    rule.evaluate.mockImplementation(() => { throw new Error('nope'); });
    await run(engine, 5, 2);
    expect((await Alert.findOne().lean()).status).toBe('open');
  });

  test('a notifier that throws does not break evaluation', async () => {
    const rule = controllableRule({ openAfter: 1 });
    const notifier = { notify: jest.fn(() => { throw new Error('slack down'); }) };
    const { engine } = makeEngine([rule], notifier);
    rule.current = [finding()];
    await expect(engine.evaluate({ now: at(0), health: {} })).resolves.toMatchObject({ errors: [] });
    expect(await Alert.countDocuments()).toBe(1);
  });

  test('overlapping evaluations are skipped', async () => {
    let release;
    const slow = { id: 'slow', evaluate: () => new Promise(r => { release = () => r([]); }) };
    const { engine } = makeEngine([slow]);
    const first = engine.evaluate({ now: at(0), health: {} });
    for (let i = 0; i < 200 && !release; i++) await new Promise(r => setTimeout(r, 5));
    const second = await engine.evaluate({ now: at(1), health: {} });
    expect(second).toEqual({ skipped: true });
    release();
    await expect(first).resolves.toMatchObject({ skipped: false });
  });

  test('open alerts from an unknown rule are left untouched', async () => {
    await Alert.create({
      type: 'old', mode: 'system', scope: { kind: 'system', id: 'x' }, severity: 'info', peakSeverity: 'info',
      title: 'legacy', ruleId: 'removed.rule', firstSeenAt: T0, lastSeenAt: T0, dedupeKey: 'old:system:x',
    });
    const rule = controllableRule();
    const { engine } = makeEngine([rule]);
    await engine.init();
    await run(engine, 5);
    expect((await Alert.findOne({ ruleId: 'removed.rule' }).lean()).status).toBe('open');
  });
});
