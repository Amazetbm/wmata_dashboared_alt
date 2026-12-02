import { Component, DestroyRef, OnInit, computed, signal, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink, RouterLinkActive } from '@angular/router';
import { EMPTY, catchError, switchMap, timer } from 'rxjs';
import { AssistantService } from '../../services/assistant.service';
import { AlertsService, AlertSummary } from '../../services/alerts.service';
import { WmataService } from '../../services/wmata.service';

const ALERT_POLL_MS = 30_000;

@Component({
  selector: 'app-nav-bar',
  standalone: true,
  imports: [RouterLink, RouterLinkActive],
  templateUrl: './nav-bar.component.html',
  styleUrl: './nav-bar.component.scss',
})
export class NavBarComponent implements OnInit {
  private readonly assistantService = inject(AssistantService);
  private readonly alertsService = inject(AlertsService);
  private readonly wmata = inject(WmataService);
  private readonly destroyRef = inject(DestroyRef);

  assistantEnabled = signal(false);
  readonly panelOpen = this.assistantService.panelOpen;
  readonly alertsOpen = this.alertsService.panelOpen;

  /** Open-alert count; 0 hides the badge (also when alerts are disabled or unreachable). */
  readonly alertCount = computed(() => this.alertsService.summary()?.total ?? 0);
  readonly alertSeverity = computed(() => this.alertsService.summary()?.highestSeverity ?? 'info');

  ngOnInit(): void {
    this.assistantService.getConfig().subscribe({
      next: cfg => this.assistantEnabled.set(cfg.enabled),
      error: () => this.assistantEnabled.set(false),
    });

    timer(0, ALERT_POLL_MS).pipe(
      switchMap(() => this.wmata.getAlertSummary().pipe(
        catchError(() => {
          this.alertsService.summary.set(null);
          return EMPTY;
        }),
      )),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe((summary: AlertSummary) => this.alertsService.summary.set(summary));
  }

  togglePanel(): void {
    this.alertsService.closePanel();
    this.assistantService.togglePanel();
  }

  toggleAlerts(): void {
    this.assistantService.closePanel();
    this.alertsService.togglePanel();
  }
}
