import { Injectable, signal } from '@angular/core';

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertMode = 'rail' | 'bus' | 'system';
export type AlertScopeKind = 'line' | 'route' | 'station' | 'system';

export interface Alert {
  _id: string;
  type: string;
  mode: AlertMode;
  scope: { kind: AlertScopeKind; id: string };
  severity: AlertSeverity;
  peakSeverity?: AlertSeverity;
  status: 'open' | 'resolved';
  title: string;
  message: string;
  details: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  count: number;
  dedupeKey: string;
}

/** A rule the engine skipped this cycle because a health check it requires is failing. */
export interface SuppressedRule {
  ruleId: string;
  failedChecks: string[];
  reasons: string[];
}

/** Alert engine status: when rules last ran and which can't run right now. */
export interface AlertEngineStatus {
  enabled: boolean;
  evaluatedAt: string | null;
  suppressed: SuppressedRule[];
  disabled: string[];
  errors: string[];
}

export interface AlertList {
  alerts: Alert[];
  page: number;
  limit: number;
  total: number;
  engine?: AlertEngineStatus;
}

export interface AlertSeverityCounts {
  info: number;
  warning: number;
  critical: number;
  total: number;
}

export interface AlertSummary {
  asOf: string;
  total: number;
  highestSeverity: AlertSeverity | null;
  byMode: Record<AlertMode, AlertSeverityCounts>;
}

/** Shared state between NavBarComponent (badge) and AlertsPanelComponent (slide-out). */
@Injectable({ providedIn: 'root' })
export class AlertsService {
  readonly panelOpen = signal(false);

  /** Latest summary from the nav-bar poll; null when alerts are disabled or unreachable. */
  readonly summary = signal<AlertSummary | null>(null);

  togglePanel(): void {
    this.panelOpen.update(v => !v);
  }

  closePanel(): void {
    this.panelOpen.set(false);
  }
}
