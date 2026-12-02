'use strict';
const { createNotifier } = require('../../../lib/alerts/notify');
const { loadConfig } = require('../../../lib/alerts/config');

const SLACK = 'https://hooks.slack.test/abc';
const HOOK  = 'https://example.test/hook';

function alert(overrides = {}) {
  return {
    _id: 'a1',
    type: 'system.feed_stale',
    mode: 'system',
    scope: { kind: 'system', id: 'trainPositions' },
    severity: 'warning',
    peakSeverity: 'warning',
    status: 'open',
    title: 'Train positions feed is stale',
    message: 'No fresh data for 5 min <threshold>',
    details: {},
    dedupeKey: 'system.feed_stale:system:trainPositions',
    ...overrides,
  };
}

function setup(env = {}, httpImpl) {
  const config = loadConfig({
    ALERTS_SLACK_WEBHOOK_URL: SLACK,
    ALERTS_WEBHOOK_URL: HOOK,
    ALERTS_DASHBOARD_URL: 'https://dash.test',
    ...env,
  });
  const http = jest.fn(httpImpl ?? (async () => ({ status: 200 })));
  const logger = { error: jest.fn() };
  const notifier = createNotifier({ config, http, logger, random: () => 0 });
  return { notifier, http, logger };
}

const bodyFor = (http, url) => http.mock.calls.filter(c => c[0] === url).map(c => c[1]);

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('payloads', () => {
  test('Slack message has title, severity, scope, message (escaped) and dashboard link', async () => {
    const { notifier, http } = setup();
    await notifier.notify('open', alert());
    const [slack] = bodyFor(http, SLACK);
    expect(slack.text).toContain('OPENED');
    expect(slack.text).toContain('Train positions feed is stale');
    const md = slack.blocks[0].text.text;
    expect(md).toContain('*Severity:* warning');
    expect(md).toContain('system:trainPositions');
    expect(md).toContain('&lt;threshold&gt;');
    expect(md).toContain('<https://dash.test|Open dashboard>');
  });

  test('generic webhook receives the alert document', async () => {
    const { notifier, http } = setup();
    const a = alert();
    await notifier.notify('escalate', a);
    expect(bodyFor(http, HOOK)).toEqual([{ event: 'escalate', alert: a }]);
  });

  test('resolve message is labelled RESOLVED', async () => {
    const { notifier, http } = setup();
    await notifier.notify('resolve', alert({ status: 'resolved' }));
    expect(bodyFor(http, SLACK)[0].text).toMatch(/^RESOLVED/);
  });

  test('no dashboard link when ALERTS_DASHBOARD_URL is unset', async () => {
    const { notifier, http } = setup({ ALERTS_DASHBOARD_URL: '' });
    await notifier.notify('open', alert());
    expect(bodyFor(http, SLACK)[0].blocks[0].text.text).not.toContain('Open dashboard');
  });

  test('no channels configured → nothing sent', async () => {
    const { notifier, http } = setup({ ALERTS_SLACK_WEBHOOK_URL: '', ALERTS_WEBHOOK_URL: '' });
    await notifier.notify('open', alert());
    expect(http).not.toHaveBeenCalled();
  });
});

describe('min severity', () => {
  test('default warning: info is dropped, warning and critical are sent', async () => {
    const { notifier, http } = setup();
    await notifier.notify('open', alert({ severity: 'info', peakSeverity: 'info' }));
    expect(http).not.toHaveBeenCalled();
    await notifier.notify('open', alert({ severity: 'critical', peakSeverity: 'critical' }));
    expect(http).toHaveBeenCalledTimes(2);
  });

  test('ALERTS_NOTIFY_MIN_SEVERITY=critical drops warnings', async () => {
    const { notifier, http } = setup({ ALERTS_NOTIFY_MIN_SEVERITY: 'critical' });
    await notifier.notify('open', alert());
    expect(http).not.toHaveBeenCalled();
  });

  test('resolve is judged by peakSeverity', async () => {
    const { notifier, http } = setup();
    await notifier.notify('resolve', alert({ severity: 'info', peakSeverity: 'warning' }));
    expect(http).toHaveBeenCalledTimes(2);
  });
});

describe('retries', () => {
  test('retries with backoff then succeeds', async () => {
    let calls = 0;
    const { notifier, http, logger } = setup({ ALERTS_WEBHOOK_URL: '' }, async () => {
      calls++;
      if (calls < 3) throw new Error('503');
      return { status: 200 };
    });
    const p = notifier.notify('open', alert());
    await jest.advanceTimersByTimeAsync(999);
    expect(http).toHaveBeenCalledTimes(1);  // first retry waits 1 s
    await jest.advanceTimersByTimeAsync(1);
    expect(http).toHaveBeenCalledTimes(2);  // second retry waits 2 s more
    await jest.advanceTimersByTimeAsync(2000);
    await p;
    expect(http).toHaveBeenCalledTimes(3);
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('gives up after 3 attempts and logs once per alert', async () => {
    const { notifier, http, logger } = setup({ ALERTS_WEBHOOK_URL: '' }, async () => { throw new Error('down'); });
    const p1 = notifier.notify('open', alert());
    await jest.advanceTimersByTimeAsync(10_000);
    await p1;
    expect(http).toHaveBeenCalledTimes(3);
    expect(logger.error).toHaveBeenCalledTimes(1);

    const p2 = notifier.notify('escalate', alert({ severity: 'critical' }));
    await jest.advanceTimersByTimeAsync(10_000);
    await p2;
    expect(http).toHaveBeenCalledTimes(6);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  test('notify never rejects', async () => {
    const { notifier } = setup({}, async () => { throw new Error('down'); });
    const p = notifier.notify('open', alert());
    await jest.advanceTimersByTimeAsync(10_000);
    await expect(p).resolves.toBeUndefined();
  });
});

describe('batching', () => {
  const rule = { id: 'bus.x', batchKey: 'bus.digest' };

  test('events with a batchKey are sent as one digest after the window', async () => {
    const { notifier, http } = setup({ ALERTS_BATCH_WINDOW_SEC: '60' });
    await notifier.notify('open', alert({ _id: 'a1', title: 'Route 16Y gap' }), rule);
    await notifier.notify('open', alert({ _id: 'a2', title: 'Route A11 gap' }), rule);
    await notifier.notify('resolve', alert({ _id: 'a3', title: 'Route 70 gap' }), rule);
    expect(http).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(60_000);
    expect(http).toHaveBeenCalledTimes(2);
    const [slack] = bodyFor(http, SLACK);
    expect(slack.text).toContain('3');
    expect(slack.blocks[0].text.text).toContain('Route 16Y gap');
    expect(slack.blocks[0].text.text).toContain('Route 70 gap');
    const [hook] = bodyFor(http, HOOK);
    expect(hook.event).toBe('digest');
    expect(hook.batchKey).toBe('bus.digest');
    expect(hook.items.map(i => i.alert._id)).toEqual(['a1', 'a2', 'a3']);
  });

  test('a new window starts after a flush', async () => {
    const { notifier, http } = setup({ ALERTS_BATCH_WINDOW_SEC: '60', ALERTS_WEBHOOK_URL: '' });
    await notifier.notify('open', alert({ _id: 'a1' }), rule);
    await notifier.notify('open', alert({ _id: 'a2' }), rule);
    await jest.advanceTimersByTimeAsync(60_000);
    await notifier.notify('open', alert({ _id: 'a3' }), rule);
    await notifier.notify('open', alert({ _id: 'a4' }), rule);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(http).toHaveBeenCalledTimes(2);
  });

  test('flush() sends pending digests immediately', async () => {
    const { notifier, http } = setup({ ALERTS_BATCH_WINDOW_SEC: '60', ALERTS_WEBHOOK_URL: '' });
    await notifier.notify('open', alert({ _id: 'a1' }), rule);
    await notifier.notify('open', alert({ _id: 'a2' }), rule);
    await notifier.flush();
    expect(http).toHaveBeenCalledTimes(1);
  });

  test('rules without batchKey, or a zero window, send immediately', async () => {
    const { notifier, http } = setup({ ALERTS_BATCH_WINDOW_SEC: '0', ALERTS_WEBHOOK_URL: '' });
    await notifier.notify('open', alert(), rule);
    expect(http).toHaveBeenCalledTimes(1);
    const s2 = setup({ ALERTS_BATCH_WINDOW_SEC: '60', ALERTS_WEBHOOK_URL: '' });
    await s2.notifier.notify('open', alert(), { id: 'no-batch' });
    expect(s2.http).toHaveBeenCalledTimes(1);
  });

  test('severity filter applies before batching', async () => {
    const { notifier, http } = setup({ ALERTS_BATCH_WINDOW_SEC: '60' });
    await notifier.notify('open', alert({ severity: 'info', peakSeverity: 'info' }), rule);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(http).not.toHaveBeenCalled();
  });
});
