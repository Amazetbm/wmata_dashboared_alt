import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { EMPTY, catchError, combineLatest, switchMap, timer } from 'rxjs';
import { WmataService } from '../../services/wmata.service';
import { MapCommandService, MapAction } from '../../services/map-command.service';
import {
  Alert, AlertEngineStatus, AlertList, AlertMode, AlertSeverity, AlertsService,
} from '../../services/alerts.service';

export const ALERTS_REFRESH_MS = 30_000;
/** The engine runs every 30 s; older than this means it has stopped. */
export const ENGINE_STALE_MS = 2 * 60_000;
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

type Tab = 'open' | 'recent';
type ModeFilter = 'all' | AlertMode;

const serverMsg = (err: any): string =>
  err?.error?.error || err?.error?.message || err?.message || 'Failed to load alerts';

@Component({
  selector: 'app-alerts-panel',
  standalone: true,
  templateUrl: './alerts-panel.component.html',
  styleUrl: './alerts-panel.component.scss',
})
export class AlertsPanelComponent {
  private readonly alertsService = inject(AlertsService);
  private readonly wmata = inject(WmataService);
  private readonly mapCommands = inject(MapCommandService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly panelOpen = this.alertsService.panelOpen;

  readonly tab = signal<Tab>('open');
  readonly modeFilter = signal<ModeFilter>('all');
  readonly severityFilter = signal<'' | AlertSeverity>('');

  readonly alerts = signal<Alert[]>([]);
  readonly total = signal(0);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly now = signal(new Date());
  readonly expanded = signal<ReadonlySet<string>>(new Set());
  readonly engine = signal<AlertEngineStatus | null>(null);

  /** Rules the engine is skipping because a health check they need is failing. */
  readonly notRunning = computed(() => this.engine()?.suppressed ?? []);

  /** Minutes since the engine last ran, when that is suspiciously long (else null). */
  readonly engineStaleMin = computed(() => {
    const at = this.engine()?.evaluatedAt;
    if (!at) return null;
    const ms = this.now().getTime() - new Date(at).getTime();
    return ms > ENGINE_STALE_MS ? Math.floor(ms / 60_000) : null;
  });

  /** Engine enabled but has not evaluated since the server started. */
  readonly engineNotYetRun = computed(() => {
    const e = this.engine();
    return !!e && e.enabled && !e.evaluatedAt;
  });

  readonly modes: ModeFilter[] = ['all', 'rail', 'bus', 'system'];
  readonly severities: AlertSeverity[] = ['critical', 'warning', 'info'];

  private readonly query = computed(() => ({
    tab: this.tab(),
    mode: this.modeFilter(),
    severity: this.severityFilter(),
  }));

  constructor() {
    combineLatest([toObservable(this.panelOpen), toObservable(this.query)]).pipe(
      switchMap(([open, q]) => {
        if (!open) return EMPTY;
        this.loading.set(true);
        return timer(0, ALERTS_REFRESH_MS).pipe(
          switchMap(() => {
            const now = new Date();
            return this.wmata.getAlerts({
              status: q.tab === 'open' ? 'open' : 'resolved',
              mode: q.mode === 'all' ? undefined : q.mode,
              severity: q.severity || undefined,
              from: q.tab === 'recent' ? new Date(now.getTime() - RECENT_WINDOW_MS).toISOString() : undefined,
              limit: 100,
            }).pipe(
              catchError(err => {
                this.error.set(serverMsg(err));
                this.loading.set(false);
                return EMPTY;
              }),
            );
          }),
        );
      }),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe((res: AlertList) => {
      this.alerts.set(res.alerts ?? []);
      this.total.set(res.total ?? 0);
      this.engine.set(res.engine ?? null);
      this.now.set(new Date());
      this.error.set(null);
      this.loading.set(false);
    });
  }

  close(): void {
    this.alertsService.closePanel();
  }

  setTab(tab: Tab): void {
    if (this.tab() === tab) return;
    this.expanded.set(new Set());
    this.tab.set(tab);
  }

  setMode(mode: ModeFilter): void {
    this.modeFilter.set(mode);
  }

  onSeverityChange(event: Event): void {
    this.severityFilter.set((event.target as HTMLSelectElement).value as '' | AlertSeverity);
  }

  toggle(id: string): void {
    const next = new Set(this.expanded());
    if (next.has(id)) next.delete(id); else next.add(id);
    this.expanded.set(next);
  }

  isExpanded(id: string): boolean {
    return this.expanded().has(id);
  }

  /** "rail.missed_trips" → "Rail missed trips". */
  ruleLabel(ruleId: string): string {
    const words = ruleId.replace(/[._]/g, ' ').trim();
    return words ? words[0].toUpperCase() + words.slice(1) : ruleId;
  }

  scopeLabel(a: Alert): string {
    const kind = a.scope.kind === 'system' ? 'System' : a.scope.kind[0].toUpperCase() + a.scope.kind.slice(1);
    return `${kind} ${a.scope.id}`;
  }

  ageLabel(iso: string | null): string {
    if (!iso) return '';
    const mins = Math.max(0, Math.floor((this.now().getTime() - new Date(iso).getTime()) / 60_000));
    if (mins < 1) return '<1m';
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ${mins % 60}m`;
    return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  }

  formatTime(iso: string | null): string {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('en-US', {
      timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  }

  detailEntries(a: Alert): { key: string; value: string }[] {
    return Object.entries(a.details ?? {}).map(([key, v]) => ({
      key,
      value: v === null || v === undefined ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v),
    }));
  }

  canFocus(a: Alert): boolean {
    return a.scope.kind === 'line' || a.scope.kind === 'route' || a.scope.kind === 'station';
  }

  /** Focus the alert's line/route/station on the right map, navigating there first if needed. */
  focusOnMap(a: Alert, event?: Event): void {
    event?.stopPropagation();
    const target = a.scope.id;
    if (a.scope.kind === 'route') {
      const action: MapAction = { action: 'focus_route', target };
      if (this.router.url.startsWith('/bus')) {
        this.mapCommands.dispatch(action);
      } else {
        this.mapCommands.setPendingBusAction(action);
        this.router.navigate(['/bus']);
      }
    } else if (a.scope.kind === 'line' || a.scope.kind === 'station') {
      const action: MapAction = a.scope.kind === 'line'
        ? { action: 'focus_line', target }
        : { action: 'focus_station', target };
      if (this.router.url.startsWith('/rail')) {
        this.mapCommands.dispatch(action);
      } else {
        this.mapCommands.setPendingRailAction(action);
        this.router.navigate(['/rail']);
      }
    } else {
      return;
    }
    this.close();
  }
}
