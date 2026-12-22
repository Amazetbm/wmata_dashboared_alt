import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import apiFetch, { ApiError, type Fetcher } from '../client.js';

const DESCRIPTION =
  'Anything wrong right now? Lists open WMATA dashboard alerts: problems confirmed ' +
  'over several 30 s polling cycles (stale feeds, schedule load/expiry/matching, missed trips). ' +
  'Each alert has severity (info/warning/critical), mode (rail/bus/system), scope {kind, id} ' +
  '(line, route, station, or system), title, message, and ageMin. notRunning lists checks that ' +
  "can't run right now, so no alerts isn't necessarily all clear. Up to 50, newest first. " +
  'Optional mode and severity filters.';

const MODE_ENUM = z.enum(['rail', 'bus', 'system']);
const SEVERITY_ENUM = z.enum(['info', 'warning', 'critical']);

interface AlertDoc {
  type: string;
  mode: string;
  scope: { kind: string; id: string };
  severity: string;
  title: string;
  message?: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

interface EngineStatus {
  evaluatedAt: string | null;
  suppressed?: { ruleId: string; failedChecks: string[]; reasons: string[] }[];
}

interface AlertsResponse {
  alerts: AlertDoc[];
  total: number;
  page: number;
  limit: number;
  engine?: EngineStatus;
}

export async function activeAlertsHandler(
  { mode, severity }: { mode?: z.infer<typeof MODE_ENUM>; severity?: z.infer<typeof SEVERITY_ENUM> },
  fetcher: Fetcher = apiFetch,
  now: () => Date = () => new Date(),
) {
  try {
    const params = new URLSearchParams({ status: 'open', limit: '50' });
    if (mode) params.set('mode', mode);
    if (severity) params.set('severity', severity);
    const data = await fetcher<AlertsResponse>(`/api/alerts?${params.toString()}`);

    const nowMs = now().getTime();
    const result = {
      count: data.total,
      alerts: (data.alerts ?? []).map(a => ({
        severity: a.severity,
        mode: a.mode,
        scope: a.scope,
        title: a.title,
        message: a.message ?? '',
        since: a.firstSeenAt,
        ageMin: Math.round((nowMs - new Date(a.firstSeenAt).getTime()) / 60000),
      })),
      // Rules suppressed by a failing health check; absent on servers without engine status
      notRunning: (data.engine?.suppressed ?? []).map(s => ({ rule: s.ruleId, waitingOn: s.reasons })),
    };
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
  } catch (err) {
    if (err instanceof ApiError && err.status === 503) {
      return {
        isError: true as const,
        content: [{ type: 'text' as const, text: 'Alerts are disabled on this server (ALERTS_ENABLED=false)' }],
      };
    }
    const msg = err instanceof ApiError ? `API error ${err.status}: ${err.message}` : String(err);
    return { content: [{ type: 'text' as const, text: JSON.stringify({ error: msg }) }], isError: true as const };
  }
}

export function registerActiveAlerts(server: McpServer) {
  server.tool(
    'active_alerts',
    DESCRIPTION,
    { mode: MODE_ENUM.optional(), severity: SEVERITY_ENUM.optional() },
    (args) => activeAlertsHandler(args),
  );
}
