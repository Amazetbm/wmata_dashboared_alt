import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideRouter } from '@angular/router';
import { NavBarComponent } from './nav-bar.component';
import { AssistantService } from '../../services/assistant.service';
import { AlertsService, AlertSummary } from '../../services/alerts.service';

function makeSummary(total: number, highestSeverity: AlertSummary['highestSeverity']): AlertSummary {
  const empty = { info: 0, warning: 0, critical: 0, total: 0 };
  return {
    asOf: '2026-12-02T15:00:00.000Z',
    total,
    highestSeverity,
    byMode: { rail: { ...empty }, bus: { ...empty }, system: { ...empty, total } },
  };
}

describe('NavBarComponent', () => {
  let fixture: ComponentFixture<NavBarComponent>;
  let httpMock: HttpTestingController;

  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    await TestBed.configureTestingModule({
      imports: [NavBarComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        AssistantService,
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(NavBarComponent);
    fixture.autoDetectChanges();
    httpMock = TestBed.inject(HttpTestingController);
    await settle(); // fire timer(0) for the alert summary poll
  });

  afterEach(() => {
    httpMock.match(() => true).forEach(r => { if (!r.cancelled) r.flush(makeSummary(0, null)); });
    httpMock.verify();
    vi.useRealTimers();
  });

  async function flushConfig(body: object, status = 200) {
    const req = httpMock.expectOne('/api/assistant/config');
    if (status === 200) req.flush(body);
    else req.flush(body, { status, statusText: 'Error' });
    await settle();
  }

  async function flushSummary(body: object, status = 200) {
    const req = httpMock.expectOne('/api/alerts/summary');
    if (status === 200) req.flush(body);
    else req.flush(body, { status, statusText: 'Error' });
    await settle();
  }

  const el = () => fixture.nativeElement as HTMLElement;

  describe('Ask button', () => {
    it('absent when config returns enabled: false', async () => {
      await flushConfig({ enabled: false });
      await flushSummary(makeSummary(0, null));
      expect(el().querySelector('.ask-btn')).toBeNull();
    });

    it('present when config returns enabled: true', async () => {
      await flushConfig({ enabled: true, provider: 'anthropic', model: 'claude-sonnet-4-6' });
      await flushSummary(makeSummary(0, null));
      expect(el().querySelector('.ask-btn')).toBeTruthy();
    });

    it('absent on config fetch error', async () => {
      await flushConfig({ error: 'fail' }, 500);
      await flushSummary(makeSummary(0, null));
      expect(el().querySelector('.ask-btn')).toBeNull();
    });
  });

  describe('Alerts badge', () => {
    beforeEach(async () => {
      await flushConfig({ enabled: true });
    });

    it('hidden when there are no open alerts', async () => {
      await flushSummary(makeSummary(0, null));
      expect(el().querySelector('.alerts-btn')).toBeNull();
    });

    it('hidden when alerts are disabled (503)', async () => {
      await flushSummary({ error: 'Alerts are disabled (ALERTS_ENABLED)' }, 503);
      expect(el().querySelector('.alerts-btn')).toBeNull();
      expect(TestBed.inject(AlertsService).summary()).toBeNull();
    });

    it('shows the open count, coloured by highest severity', async () => {
      await flushSummary(makeSummary(3, 'critical'));
      const btn = el().querySelector('.alerts-btn') as HTMLButtonElement;
      expect(btn).toBeTruthy();
      expect(btn.querySelector('.alerts-count')?.textContent?.trim()).toBe('3');
      expect(btn.classList).toContain('sev-critical');
    });

    it('uses the warning class for a warning-only summary', async () => {
      await flushSummary(makeSummary(1, 'warning'));
      expect(el().querySelector('.alerts-btn')?.classList).toContain('sev-warning');
    });

    it('refreshes every 30 s and hides once alerts clear', async () => {
      await flushSummary(makeSummary(2, 'warning'));
      expect(el().querySelector('.alerts-btn')).toBeTruthy();
      await vi.advanceTimersByTimeAsync(30_000);
      await flushSummary(makeSummary(0, null));
      expect(el().querySelector('.alerts-btn')).toBeNull();
    });

    it('toggles the alerts panel and closes the assistant panel', async () => {
      await flushSummary(makeSummary(1, 'warning'));
      const alerts = TestBed.inject(AlertsService);
      const assistant = TestBed.inject(AssistantService);
      assistant.panelOpen.set(true);

      (el().querySelector('.alerts-btn') as HTMLButtonElement).click();
      await settle();
      expect(alerts.panelOpen()).toBe(true);
      expect(assistant.panelOpen()).toBe(false);
      expect(el().querySelector('.alerts-btn')?.classList).toContain('active');

      (el().querySelector('.ask-btn') as HTMLButtonElement).click();
      await settle();
      expect(assistant.panelOpen()).toBe(true);
      expect(alerts.panelOpen()).toBe(false);
    });
  });
});
