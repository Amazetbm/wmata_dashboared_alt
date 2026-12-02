'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const Alert = require('../../../models/Alert');
const { getAlertsTool } = require('../../../assistant/toolHandlers/getAlerts');
const { TOOL_DEFINITIONS } = require('../../../assistant/tools');

let mongod;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
afterEach(async () => {
  await Alert.deleteMany({});
  delete process.env.ALERTS_ENABLED;
});

const NOW = new Date('2026-12-02T15:00:00Z');
function doc(i, overrides = {}) {
  return {
    type: 'system.feed_stale', mode: 'system', scope: { kind: 'system', id: `f${i}` },
    severity: 'warning', peakSeverity: 'warning', status: 'open',
    title: `Feed ${i} stale`, message: 'msg', details: { big: 'x'.repeat(100) }, ruleId: 'system.feed_stale',
    firstSeenAt: new Date(NOW.getTime() - (i + 1) * 60_000), lastSeenAt: NOW, dedupeKey: `k${i}`,
    ...overrides,
  };
}

describe('get_alerts tool', () => {
  test('is registered with the shared handler', () => {
    const def = TOOL_DEFINITIONS.find(t => t.name === 'get_alerts');
    expect(def).toBeDefined();
    expect(def.handler).toBe(getAlertsTool);
    expect(def.inputSchema.properties.status.enum).toEqual(['open', 'resolved']);
  });

  test('returns enabled:false when ALERTS_ENABLED is off', async () => {
    const out = await getAlertsTool({}, NOW);
    expect(out.enabled).toBe(false);
  });

  test('returns compact open alerts without details', async () => {
    process.env.ALERTS_ENABLED = 'true';
    await Alert.create([doc(0), doc(1, { mode: 'rail', scope: { kind: 'line', id: 'RD' } })]);
    const out = await getAlertsTool({}, NOW);
    expect(out).toMatchObject({ enabled: true, status: 'open', total: 2 });
    expect(out.alerts[0]).toEqual({
      severity: 'warning', mode: 'system', scope: { kind: 'system', id: 'f0' },
      title: 'Feed 0 stale', message: 'msg', since: expect.any(Date), ageMin: 1,
    });
    expect(out.alerts[0]).not.toHaveProperty('details');
  });

  test('applies mode filter and caps at 25', async () => {
    process.env.ALERTS_ENABLED = 'true';
    await Alert.create(Array.from({ length: 30 }, (_, i) => doc(i)));
    const out = await getAlertsTool({ mode: 'system' }, NOW);
    expect(out.alerts).toHaveLength(25);
    expect(out.total).toBe(30);
    const rail = await getAlertsTool({ mode: 'rail' }, NOW);
    expect(rail.total).toBe(0);
  });
});
