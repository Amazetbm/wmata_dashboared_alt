import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpTestingController, TestRequest, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { Router, provideRouter } from '@angular/router';
import { AlertsPanelComponent } from './alerts-panel.component';
import { Alert, AlertsService } from '../../services/alerts.service';
import { MapCommandService } from '../../services/map-command.service';

const NOW = new Date('2026-12-02T15:00:00.000Z');

function makeAlert(overrides: Partial<Alert> = {}): Alert {
  return {
    _id: 'a1',
    type: 'system.feed_stale',
    mode: 'system',
    scope: { kind: 'system', id: 'trainPositions' },
    severity: 'warning',
    peakSeverity: 'warning',
    status: 'open',
    title: 'Train positions feed is stale',
    message: 'No fresh data for 5 min',
    details: { feed: 'trainPositions', ageSec: 300, lastDataAt: null },
    firstSeenAt: '2026-12-02T14:48:00.000Z',
    lastSeenAt: '2026-12-02T15:00:00.000Z',
    resolvedAt: null,
    count: 25,
    dedupeKey: 'system.feed_stale:system:trainPositions',
    ...overrides,
  };
}

const list = (alerts: Alert[], total = alerts.length) => ({ alerts, total, page: 1, limit: 100 });

describe('AlertsPanelComponent', () => {
  let fixture: ComponentFixture<AlertsPanelComponent>;
  let httpMock: HttpTestingController;
  let alertsService: AlertsService;
  let router: Router;
  let mapCommands: MapCommandService;

  // TestBed.tick() flushes root effects (toObservable) the way an app tick does after a click
  const settle = async () => { TestBed.tick(); await vi.advanceTimersByTimeAsync(0); };
  const el = () => fixture.nativeElement as HTMLElement;
  const isAlertsReq = (r: { url: string }) => r.url === '/api/alerts';

  async function open() {
    alertsService.panelOpen.set(true);
    await settle();
  }

  async function flush(body: object, req?: TestRequest) {
    (req ?? httpMock.expectOne(isAlertsReq)).flush(body);
    await settle();
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    await TestBed.configureTestingModule({
      imports: [AlertsPanelComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();

    fixture = TestBed.createComponent(AlertsPanelComponent);
    httpMock = TestBed.inject(HttpTestingController);
    alertsService = TestBed.inject(AlertsService);
    router = TestBed.inject(Router);
    mapCommands = TestBed.inject(MapCommandService);
    fixture.autoDetectChanges();
    await settle();
  });

  afterEach(() => {
    httpMock.match(() => true).forEach(r => { if (!r.cancelled) r.flush(list([])); });
    httpMock.verify();
    vi.useRealTimers();
  });

  it('renders nothing and polls nothing while closed', async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    httpMock.expectNone(isAlertsReq);
    expect(el().querySelector('.alerts-panel')).toBeNull();
  });

  it('loads open alerts when opened and shows title, scope and age', async () => {
    await open();
    const req = httpMock.expectOne(isAlertsReq);
    expect(req.request.params.get('status')).toBe('open');
    expect(req.request.params.has('mode')).toBe(false);
    await flush(list([makeAlert()]), req);

    const row = el().querySelector('.alert-row')!;
    expect(row.getAttribute('data-severity')).toBe('warning');
    expect(row.querySelector('.alert-title')?.textContent).toContain('Train positions feed is stale');
    expect(row.querySelector('.scope')?.textContent?.trim()).toBe('System trainPositions');
    expect(row.querySelector('.age')?.textContent?.trim()).toBe('12m');
  });

  it('shows an empty state', async () => {
    await open();
    await flush(list([]));
    expect(el().querySelector('.state.empty')?.textContent).toContain('No open alerts');
  });

  describe('engine status ("no alerts" vs "alerts can\'t run")', () => {
    const engine = (over: object = {}) => ({
      enabled: true,
      evaluatedAt: '2026-12-02T14:59:30.000Z',
      suppressed: [
        { ruleId: 'rail.missed_trips', failedChecks: ['railScheduleMatchHealthy'], reasons: ['Rail schedule matching unhealthy'] },
        { ruleId: 'rail.line_on_time', failedChecks: ['railScheduleMatchHealthy'], reasons: ['Rail schedule matching unhealthy'] },
      ],
      disabled: ['bus.missed_trips'],
      errors: [],
      ...over,
    });

    it('lists suppressed rules and what they wait on', async () => {
      await open();
      await flush({ ...list([makeAlert()]), engine: engine() });
      const block = el().querySelector('.not-running');
      expect(block?.querySelector('.not-running-title')?.textContent).toContain('Not running (2)');
      const items = Array.from(block!.querySelectorAll('li')).map(li => [
        li.querySelector('.rule')?.textContent?.trim(),
        li.querySelector('.why')?.textContent?.trim(),
      ]);
      expect(items).toEqual([
        ['Rail missed trips', 'waiting on: Rail schedule matching unhealthy'],
        ['Rail line on time', 'waiting on: Rail schedule matching unhealthy'],
      ]);
      // Flag-disabled rules are not listed
      expect(block!.textContent).not.toContain('Bus missed trips');
    });

    it('empty state says rules are not running instead of a plain "No open alerts."', async () => {
      await open();
      await flush({ ...list([]), engine: engine() });
      expect(el().querySelector('.state.empty')?.textContent?.trim()).toBe('No open alerts — but 2 rules are not running.');
    });

    it('plain empty state when everything is running', async () => {
      await open();
      await flush({ ...list([]), engine: engine({ suppressed: [] }) });
      expect(el().querySelector('.not-running')).toBeNull();
      expect(el().querySelector('.state.empty')?.textContent?.trim()).toBe('No open alerts.');
    });

    it('warns when the engine has not run for more than 2 minutes', async () => {
      await open();
      await flush({ ...list([]), engine: engine({ suppressed: [], evaluatedAt: '2026-12-02T14:46:00.000Z' }) });
      expect(el().querySelector('.engine-warning')?.textContent).toContain('Alert engine last ran 14 min ago');
    });

    it('notes when the engine has not run since startup', async () => {
      await open();
      await flush({ ...list([]), engine: engine({ suppressed: [], evaluatedAt: null }) });
      expect(el().querySelector('.engine-warning')?.textContent).toContain("hasn't run yet");
    });

    it('older servers without engine status render as before', async () => {
      await open();
      await flush(list([]));
      expect(el().querySelector('.not-running')).toBeNull();
      expect(el().querySelector('.engine-warning')).toBeNull();
      expect(el().querySelector('.state.empty')?.textContent?.trim()).toBe('No open alerts.');
    });

    it('the Recent tab does not show the not-running block', async () => {
      await open();
      await flush({ ...list([]), engine: engine() });
      (el().querySelectorAll('.tab')[1] as HTMLButtonElement).click();
      await settle();
      await flush({ ...list([]), engine: engine() });
      expect(el().querySelector('.not-running')).toBeNull();
    });
  });

  it('shows the server error message', async () => {
    await open();
    httpMock.expectOne(isAlertsReq).flush({ error: 'Alerts are disabled (ALERTS_ENABLED)' }, { status: 503, statusText: 'x' });
    await settle();
    expect(el().querySelector('.state.error')?.textContent).toContain('ALERTS_ENABLED');
  });

  it('refreshes every 30 s while open, and stops when closed', async () => {
    await open();
    await flush(list([]));
    await vi.advanceTimersByTimeAsync(30_000);
    await flush(list([makeAlert()]));
    expect(el().querySelectorAll('.alert-row')).toHaveLength(1);

    alertsService.closePanel();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    httpMock.expectNone(isAlertsReq);
  });

  it('Recent tab requests resolved alerts from the last 24 h', async () => {
    await open();
    await flush(list([]));
    (el().querySelectorAll('.tab')[1] as HTMLButtonElement).click();
    await settle();
    const req = httpMock.expectOne(isAlertsReq);
    expect(req.request.params.get('status')).toBe('resolved');
    expect(req.request.params.get('from')).toBe('2026-12-01T15:00:00.000Z');
    await flush(list([makeAlert({ status: 'resolved', resolvedAt: '2026-12-02T14:30:00.000Z' })]), req);
    expect(el().querySelector('.age')?.textContent).toContain('resolved 30m ago');
  });

  it('mode chips and severity select filter the request', async () => {
    await open();
    await flush(list([]));

    (el().querySelector('.chip[data-mode="rail"]') as HTMLButtonElement).click();
    await settle();
    let req = httpMock.expectOne(isAlertsReq);
    expect(req.request.params.get('mode')).toBe('rail');
    await flush(list([]), req);

    const select = el().querySelector('.severity-select') as HTMLSelectElement;
    select.value = 'critical';
    select.dispatchEvent(new Event('change'));
    await settle();
    req = httpMock.expectOne(isAlertsReq);
    expect(req.request.params.get('mode')).toBe('rail');
    expect(req.request.params.get('severity')).toBe('critical');
    await flush(list([]), req);
  });

  it('expands a row to show timestamps, count and details', async () => {
    await open();
    await flush(list([makeAlert()]));
    expect(el().querySelector('.alert-details')).toBeNull();

    (el().querySelector('.alert-summary') as HTMLButtonElement).click();
    await settle();
    const details = el().querySelector('.alert-details')!;
    expect(details.textContent).toContain('No fresh data for 5 min');
    expect(details.textContent).toContain('ageSec');
    expect(details.textContent).toContain('300');
    expect(details.textContent).toContain('25');
    // System-scoped alerts have nothing to focus on the map
    expect(details.querySelector('.focus-btn')).toBeNull();

    (el().querySelector('.alert-summary') as HTMLButtonElement).click();
    await settle();
    expect(el().querySelector('.alert-details')).toBeNull();
  });

  describe('Show on map', () => {
    async function expandWith(alert: Alert) {
      await open();
      await flush(list([alert]));
      (el().querySelector('.alert-summary') as HTMLButtonElement).click();
      await settle();
      return el().querySelector('.focus-btn') as HTMLButtonElement;
    }

    it('line alert on /bus: queues a pending rail action and navigates to /rail', async () => {
      vi.spyOn(router, 'url', 'get').mockReturnValue('/bus');
      const nav = vi.spyOn(router, 'navigate').mockResolvedValue(true);
      const btn = await expandWith(makeAlert({ mode: 'rail', scope: { kind: 'line', id: 'RD' } }));
      btn.click();
      await settle();
      expect(nav).toHaveBeenCalledWith(['/rail']);
      expect(mapCommands.drainPendingRailAction()).toEqual({ action: 'focus_line', target: 'RD' });
      expect(alertsService.panelOpen()).toBe(false);
    });

    it('station alert on /rail: dispatches focus_station directly', async () => {
      vi.spyOn(router, 'url', 'get').mockReturnValue('/rail');
      const nav = vi.spyOn(router, 'navigate');
      const dispatch = vi.spyOn(mapCommands, 'dispatch');
      const btn = await expandWith(makeAlert({ mode: 'rail', scope: { kind: 'station', id: 'A01' } }));
      btn.click();
      expect(dispatch).toHaveBeenCalledWith({ action: 'focus_station', target: 'A01' });
      expect(nav).not.toHaveBeenCalled();
    });

    it('rail.bunching_gap alert (dedupeKey has direction, scope is the line) focuses the line', async () => {
      vi.spyOn(router, 'url', 'get').mockReturnValue('/rail');
      const dispatch = vi.spyOn(mapCommands, 'dispatch');
      const btn = await expandWith(makeAlert({
        type: 'rail.bunching_gap', mode: 'rail', severity: 'info', scope: { kind: 'line', id: 'YL' },
        dedupeKey: 'rail.bunching_gap:line:YL:1', title: 'Yellow Line (direction 1): bunched trains',
        details: { direction: 1, trainCount: 6, bunching: 'trains 508 & 406 at circuits 20/24 (0.20× ideal spacing)' },
      }));
      btn.click();
      expect(dispatch).toHaveBeenCalledWith({ action: 'focus_line', target: 'YL' });
    });

    it('rail.elevator_outage alert on /bus: queues focus_station on the rail map', async () => {
      vi.spyOn(router, 'url', 'get').mockReturnValue('/bus');
      const nav = vi.spyOn(router, 'navigate').mockResolvedValue(true);
      const btn = await expandWith(makeAlert({
        type: 'rail.elevator_outage', mode: 'rail', severity: 'info', scope: { kind: 'station', id: 'A01' },
        dedupeKey: 'rail.elevator_outage:unit:ELEVATOR:A01X01', title: 'Elevator out at Metro Center',
        details: { unit: 'A01X01', station: 'Metro Center' },
      }));
      btn.click();
      await settle();
      expect(nav).toHaveBeenCalledWith(['/rail']);
      expect(mapCommands.drainPendingRailAction()).toEqual({ action: 'focus_station', target: 'A01' });
    });

    it('route alert on /rail: queues a pending bus action and navigates to /bus', async () => {
      vi.spyOn(router, 'url', 'get').mockReturnValue('/rail');
      const nav = vi.spyOn(router, 'navigate').mockResolvedValue(true);
      const btn = await expandWith(makeAlert({ mode: 'bus', scope: { kind: 'route', id: '16Y' } }));
      btn.click();
      expect(nav).toHaveBeenCalledWith(['/bus']);
      expect(mapCommands.drainPendingBusAction()).toEqual({ action: 'focus_route', target: '16Y' });
    });

    it('route alert on /bus: dispatches focus_route directly', async () => {
      vi.spyOn(router, 'url', 'get').mockReturnValue('/bus');
      const dispatch = vi.spyOn(mapCommands, 'dispatch');
      const btn = await expandWith(makeAlert({ mode: 'bus', scope: { kind: 'route', id: '16Y' } }));
      btn.click();
      expect(dispatch).toHaveBeenCalledWith({ action: 'focus_route', target: '16Y' });
    });
  });

  it('backdrop click closes the panel', async () => {
    await open();
    await flush(list([]));
    (el().querySelector('.panel-backdrop') as HTMLElement).click();
    await settle();
    expect(alertsService.panelOpen()).toBe(false);
    expect(el().querySelector('.alerts-panel')).toBeNull();
  });
});
