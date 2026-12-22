import { jest } from '@jest/globals';
import { createRequire } from 'module';
import { activeAlertsHandler } from '../tools/active_alerts.js';
import { ApiError } from '../client.js';

const require = createRequire(import.meta.url);
const fixture = require('./fixtures/alerts_open.json');
const NOW = () => new Date('2026-12-02T15:00:00.000Z');

describe('activeAlertsHandler', () => {
  it('requests open alerts with a limit of 50', async () => {
    const fetcher = jest.fn().mockResolvedValue(fixture);
    await activeAlertsHandler({}, fetcher as any, NOW);
    expect(fetcher).toHaveBeenCalledWith('/api/alerts?status=open&limit=50');
  });

  it('passes mode and severity filters', async () => {
    const fetcher = jest.fn().mockResolvedValue(fixture);
    await activeAlertsHandler({ mode: 'rail', severity: 'critical' }, fetcher as any, NOW);
    expect(fetcher).toHaveBeenCalledWith('/api/alerts?status=open&limit=50&mode=rail&severity=critical');
  });

  it('reshapes alerts into a compact list with ageMin', async () => {
    const fetcher = jest.fn().mockResolvedValue(fixture);
    const result = await activeAlertsHandler({}, fetcher as any, NOW);
    expect(result.isError).toBeUndefined();
    const data = JSON.parse(result.content[0].text);
    expect(data.count).toBe(2);
    expect(data.alerts[0]).toEqual({
      severity: 'warning',
      mode: 'system',
      scope: { kind: 'system', id: 'busTripUpdates' },
      title: 'Bus trip updates (GTFS-RT) feed is stale',
      message: 'No fresh bus trip updates (gtfs-rt) data for 6 min (threshold 180s).',
      since: '2026-12-02T14:58:00.000Z',
      ageMin: 2,
    });
    expect(data.alerts[1].ageMin).toBe(16);
    expect(data.alerts[0]).not.toHaveProperty('details');
  });

  it('returns an empty list when nothing is open', async () => {
    const fetcher = jest.fn().mockResolvedValue({ alerts: [], total: 0, page: 1, limit: 50 });
    const result = await activeAlertsHandler({}, fetcher as any, NOW);
    expect(JSON.parse(result.content[0].text)).toEqual({ count: 0, alerts: [], notRunning: [] });
  });

  it('lists rules that cannot run (engine.suppressed) as notRunning', async () => {
    const withEngine = require('./fixtures/alerts_open_engine.json');
    const fetcher = jest.fn().mockResolvedValue(withEngine);
    const data = JSON.parse((await activeAlertsHandler({}, fetcher as any, NOW)).content[0].text);
    expect(data.alerts[0]).toMatchObject({
      severity: 'critical', mode: 'system', scope: { kind: 'system', id: 'schedule_match:rail' },
      title: 'Rail schedule matching unavailable', ageMin: 10,
    });
    expect(data.notRunning).toEqual([
      { rule: 'rail.missed_trips', waitingOn: ['Rail schedule matching unhealthy'] },
      { rule: 'rail.line_on_time', waitingOn: ['Rail schedule matching unhealthy'] },
    ]);
  });

  it('a server response without engine status still works (notRunning empty)', async () => {
    const fetcher = jest.fn().mockResolvedValue(fixture); // pre-engine fixture shape
    const data = JSON.parse((await activeAlertsHandler({}, fetcher as any, NOW)).content[0].text);
    expect(data.count).toBe(2);
    expect(data.notRunning).toEqual([]);
  });

  it('returns isError with a clear message when alerts are disabled (503)', async () => {
    const fetcher = jest.fn().mockRejectedValue(new ApiError(503, 'Alerts are disabled (ALERTS_ENABLED)'));
    const result = await activeAlertsHandler({}, fetcher as any, NOW);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('disabled');
  });

  it('returns isError for other API errors', async () => {
    const fetcher = jest.fn().mockRejectedValue(new ApiError(500, 'boom'));
    const result = await activeAlertsHandler({}, fetcher as any, NOW);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('API error 500');
  });

  it('is registered on the server', async () => {
    const { createServer } = await import('../factory.js');
    const server = createServer();
    const tools = (server as any)._registeredTools ?? {};
    expect(Object.keys(tools)).toContain('active_alerts');
  });
});
