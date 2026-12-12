'use strict';
const { plural } = require('./format');

/** "Metro Center, G and 13th St Entrance" → "Metro Center" */
const stationOnly = name => (name ?? '').split(',')[0].trim() || null;

/**
 * rail.elevator_outage — one info alert per out-of-service ELEVATOR, and one warning per
 * station with ALERT_RAIL_ELEVATOR_STATION_WARN or more elevators out at once.
 *
 * - Keyed by UnitType + UnitName: WMATA reuses unit names across types (an elevator and an
 *   escalator can both be "N07X01", even in the same snapshot).
 * - Escalators are ignored (~31 out at any time — they'd swamp the panel).
 * - Resolves only after ALERT_RAIL_ELEVATOR_RESOLVE_CYCLES clear cycles (default 30 min):
 *   ~8% of outages reappear within 30 min of clearing.
 */
function createElevatorOutageRule(config) {
  const c = config.rail;
  return {
    id: 'rail.elevator_outage',
    openAfter: 2,
    resolveAfter: c.elevatorResolveCycles,
    requires: ['railElevatorFeedFresh'],
    evaluate({ data }) {
      const outages = data?.rail?.elevators;
      if (!Array.isArray(outages)) return [];
      const elevators = outages.filter(o => o.UnitType === 'ELEVATOR' && o.UnitName && o.StationCode);

      const findings = [];
      const byStation = new Map();
      for (const e of elevators) {
        const list = byStation.get(e.StationCode) ?? [];
        list.push(e);
        byStation.set(e.StationCode, list);
        findings.push({
          dedupeKey: `rail.elevator_outage:unit:ELEVATOR:${e.UnitName}`,
          type: 'rail.elevator_outage',
          mode: 'rail',
          scope: { kind: 'station', id: e.StationCode },
          severity: 'info',
          title: `Elevator out at ${stationOnly(e.StationName) ?? e.StationCode}`,
          message: [e.LocationDescription, e.SymptomDescription].filter(Boolean).join(' — '),
          details: {
            unit: e.UnitName,
            station: e.StationName ?? e.StationCode,
            location: e.LocationDescription ?? null,
            symptom: e.SymptomDescription ?? null,
            outOfServiceSince: e.DateOutOfServ ?? null,
            estimatedReturn: e.EstimatedReturnToService ?? null,
          },
        });
      }

      for (const [code, list] of byStation) {
        if (list.length < c.elevatorStationWarn) continue;
        const name = stationOnly(list[0].StationName) ?? code;
        findings.push({
          dedupeKey: `rail.elevator_outage:station:${code}`,
          type: 'rail.elevator_outage',
          mode: 'rail',
          scope: { kind: 'station', id: code },
          severity: 'warning',
          title: `${plural(list.length, 'elevator')} out at ${name}`,
          message: `Step-free access at ${name} may be unavailable.`,
          details: {
            elevatorsOut: list.length,
            units: list.map(e => `${e.UnitName} (${e.LocationDescription ?? 'unknown location'})`).join('; '),
          },
        });
      }
      return findings;
    },
  };
}

module.exports = { createElevatorOutageRule };
