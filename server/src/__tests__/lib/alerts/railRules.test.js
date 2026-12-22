'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const Alert = require('../../../models/Alert');
const { createEngine } = require('../../../lib/alerts/engine');
const { loadConfig } = require('../../../lib/alerts/config');
const { createMissedTripsRule } = require('../../../lib/alerts/rules/rail/missedTrips');
const { createCanceledTripsRule } = require('../../../lib/alerts/rules/rail/canceledTrips');
const { createLineOnTimeRule } = require('../../../lib/alerts/rules/rail/lineOnTime');
const { createBunchingGapRule, trackSpacing } = require('../../../lib/alerts/rules/rail/bunchingGap');
const { createElevatorOutageRule } = require('../../../lib/alerts/rules/rail/elevatorOutage');
const { buildRules } = require('../../../lib/alerts/rules');
const { computeAdherence } = require('../../../jobs/poller');

let mongod;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Alert.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
afterEach(async () => { await Alert.deleteMany({}); });

const silent = { log: () => {}, warn: () => {}, error: () => {} };
const config = loadConfig({});
const T0 = new Date('2026-12-11T22:00:00Z'); // 17:00 ET — service hours
const at = cycle => new Date(T0.getTime() + cycle * 30_000);
const HEALTHY = {
  railFeedFresh: true, railTripUpdatesFresh: true, railScheduleMatchHealthy: true, railElevatorFeedFresh: true,
};

function harness(rule) {
  const notifier = { notify: jest.fn() };
  const engine = createEngine({ rules: [rule], Alert, notifier, logger: silent });
  let cycle = 0;
  return {
    notifier,
    /** Run `n` cycles with the same rail data. */
    async run(n, rail, health = HEALTHY, nowFn = at) {
      let r;
      for (let i = 0; i < n; i++) r = await engine.evaluate({ now: nowFn(cycle++), data: { rail }, health, config });
      return r;
    },
    open: () => Alert.find({ status: 'open' }).lean(),
    all: () => Alert.find({}).lean(),
  };
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

const trip = (tripId, startMin, endMin) => ({
  tripId, headsign: 'Greenbelt', directionId: 0, lineCode: 'YL',
  start: new Date(T0.getTime() + startMin * 60000), end: new Date(T0.getTime() + endMin * 60000),
});
const tripStatus = (missed, late = []) => ({
  YL: { missed: missed.map((id, i) => trip(id, i, 40 + i)), late: late.map(id => trip(id, 0, 50)), eligible: 20 },
});

/** WMATA StandardRoutes: one track per direction, `n` circuits with SeqNum = index. */
function standardRoutes(line, n = 100) {
  const circuits = Array.from({ length: n }, (_, i) => ({ SeqNum: i, CircuitId: 1000 + i, StationCode: null }));
  return [1, 2].map(TrackNum => ({ LineCode: line, TrackNum, TrackCircuits: circuits }));
}
/** WMATA TrainPositions on direction 1 at the given circuit sequence numbers. */
function trainPositions(line, seqs, dir = 1) {
  return seqs.map((s, i) => ({
    TrainId: `${line}${dir}${i}`, TrainNumber: `${i}`, CarCount: 6, DirectionNum: dir,
    CircuitId: 1000 + s, DestinationStationCode: null, LineCode: line, SecondsAtLocation: 0, ServiceType: 'Normal',
  }));
}
const headway = (positions, routes) => computeAdherence(positions, routes);

/** WMATA ElevatorIncidents entry. */
function outage(UnitName, StationCode, UnitType = 'ELEVATOR', StationName = 'Metro Center, G and 13th St Entrance') {
  return {
    UnitName, UnitType, UnitStatus: null, StationCode, StationName,
    LocationDescription: `${UnitType === 'ELEVATOR' ? 'Elevator' : 'Escalator'} between mezzanine and platform`,
    SymptomDescription: 'Minor Repair', DateOutOfServ: '2026-12-11T10:42:00', EstimatedReturnToService: '2026-12-12T23:59:59',
  };
}

// ── rail.missed_trips ────────────────────────────────────────────────────────

describe('rail.missed_trips', () => {
  test('opens a warning at 2 missed, escalates to critical at 4, resolves when they age out', async () => {
    const h = harness(createMissedTripsRule(config));
    await h.run(1, { tripStatus: tripStatus(['m1']) });
    await h.run(2, { tripStatus: tripStatus(['m1', 'm2'], ['l1']) });
    let [a] = await h.open();
    expect(a).toMatchObject({ type: 'rail.missed_trips', severity: 'warning', scope: { kind: 'line', id: 'YL' } });
    expect(a.title).toBe('Yellow Line: 2 missed trips in the last 60 min');
    expect(a.details.missedTrips).toContain('m1 to Greenbelt 17:00–17:40');
    expect(a.details.lateStarts).toContain('l1');

    await h.run(1, { tripStatus: tripStatus(['m1', 'm2', 'm3', 'm4']) });
    [a] = await h.open();
    expect(a.severity).toBe('critical');
    expect(h.notifier.notify).toHaveBeenCalledWith('escalate', expect.anything(), expect.anything());

    await h.run(3, { tripStatus: tripStatus(['m4']) });
    expect(await h.open()).toHaveLength(1);
    await h.run(1, { tripStatus: tripStatus(['m4']) });
    expect(await h.open()).toHaveLength(0);
  });

  test('suppressed while schedule matching is unhealthy — no alert, nothing resolved', async () => {
    const h = harness(createMissedTripsRule(config));
    const sick = { ...HEALTHY, railScheduleMatchHealthy: false };
    const r = await h.run(5, { tripStatus: tripStatus(['m1', 'm2', 'm3']) }, sick);
    expect(r.suppressed).toEqual(['rail.missed_trips']);
    expect(await h.all()).toHaveLength(0);

    // An open alert survives a period of suppression untouched
    await h.run(2, { tripStatus: tripStatus(['m1', 'm2']) });
    await h.run(10, { tripStatus: {} }, sick);
    expect(await h.open()).toHaveLength(1);
  });

  test('thresholds come from config', async () => {
    const h = harness(createMissedTripsRule(loadConfig({ ALERT_RAIL_MISSED_WARN: '3', ALERT_RAIL_MISSED_CRIT: '5' })));
    await h.run(3, { tripStatus: tripStatus(['m1', 'm2']) });
    expect(await h.open()).toHaveLength(0);
    await h.run(2, { tripStatus: tripStatus(['m1', 'm2', 'm3']) });
    expect((await h.open())[0].severity).toBe('warning');
  });
});

// ── rail.canceled_trips ──────────────────────────────────────────────────────

describe('rail.canceled_trips', () => {
  const canceled = ids => ({ GR: ids.map(id => ({ tripId: id, lineCode: 'GR' })) });

  test('info at 1, escalates to warning at 3, resolves when none in the window', async () => {
    const h = harness(createCanceledTripsRule(config));
    await h.run(2, { canceled: canceled(['c1']) });
    let [a] = await h.open();
    expect(a).toMatchObject({ severity: 'info', scope: { kind: 'line', id: 'GR' } });

    await h.run(1, { canceled: canceled(['c1', 'c2', 'c3']) });
    [a] = await h.open();
    expect(a.severity).toBe('warning');
    expect(a.details.canceledTrips).toBe('c1; c2; c3');

    await h.run(4, { canceled: {} });
    expect(await h.open()).toHaveLength(0);
  });

  test('does not require schedule matching', async () => {
    const h = harness(createCanceledTripsRule(config));
    await h.run(2, { canceled: canceled(['c1']) }, { ...HEALTHY, railScheduleMatchHealthy: false });
    expect(await h.open()).toHaveLength(1);
  });
});

// ── rail.line_on_time ────────────────────────────────────────────────────────

describe('rail.line_on_time', () => {
  const sas = (onTime, minor, significant, early = 0, noPrediction = 0) => ({
    scheduleAdherence: { lineSummaries: [{ lineCode: 'BL', total: onTime + minor + significant + early + noPrediction, early, onTime, minor, significant, noPrediction }] },
  });

  test('opens only after being below target for openAfter cycles (10 min)', async () => {
    const h = harness(createLineOnTimeRule(config));
    await h.run(19, sas(7, 2, 1));          // 70%
    expect(await h.open()).toHaveLength(0);
    await h.run(1, sas(7, 2, 1));
    const [a] = await h.open();
    expect(a).toMatchObject({ severity: 'warning', scope: { kind: 'line', id: 'BL' } });
    expect(a.title).toBe('Blue Line on-time 70% (target 80%)');
  });

  test('critical below the second threshold; noPrediction is not in the denominator', async () => {
    const h = harness(createLineOnTimeRule(config));
    await h.run(20, sas(5, 3, 2, 0, 40));   // 50% of predicted; 40 unpredicted ignored
    expect((await h.open())[0]).toMatchObject({ severity: 'critical', details: { onTimePct: 50, predictedTrains: 10 } });
  });

  test('ignores lines with too few predicted trains; resolves when back above target', async () => {
    const h = harness(createLineOnTimeRule(config));
    await h.run(25, sas(1, 2, 1));          // 4 predicted < 5
    expect(await h.open()).toHaveLength(0);

    await h.run(20, sas(7, 2, 1));
    expect(await h.open()).toHaveLength(1);
    await h.run(6, sas(9, 1, 0));           // 90%
    expect(await h.open()).toHaveLength(0);
  });

  test('ALERT_RAIL_ONTIME_PCT / OPEN_CYCLES from config', async () => {
    const h = harness(createLineOnTimeRule(loadConfig({ ALERT_RAIL_ONTIME_PCT: '75', ALERT_RAIL_ONTIME_OPEN_CYCLES: '2' })));
    await h.run(2, sas(8, 2, 0));           // 80% ≥ 75
    expect(await h.open()).toHaveLength(0);
    await h.run(2, sas(7, 3, 0));           // 70%
    expect(await h.open()).toHaveLength(1);
  });
});

// ── rail.bunching_gap ────────────────────────────────────────────────────────

describe('rail.bunching_gap', () => {
  // 100-circuit track, 4 trains → ideal spacing 20
  const routes = standardRoutes('RD');
  const even    = headway(trainPositions('RD', [20, 40, 60, 80]), routes);
  const bunched = headway(trainPositions('RD', [20, 24, 60, 80]), routes);  // 4/20 = 0.2
  const gapped  = headway(trainPositions('RD', [10, 15, 20, 75]), routes);  // 55/20 = 2.75
  const bigGap  = headway(trainPositions('RD', [5, 10, 15, 80]), routes);   // 65/20 = 3.25

  test('trackSpacing finds the worst consecutive pairs', () => {
    const { bunch, gap } = trackSpacing(
      [{ trainId: 'a', currentSeq: 50 }, { trainId: 'b', currentSeq: 10 }, { trainId: 'c', currentSeq: 14 }], 20);
    expect(bunch).toMatchObject({ trains: ['b', 'c'], ratio: 0.2 });
    expect(gap).toMatchObject({ trains: ['c', 'a'], ratio: 1.8 });
  });

  test('computeAdherence exposes per-track ideal spacing', () => {
    expect(even.tracks).toEqual([{ lineCode: 'RD', directionNum: 1, routeLen: 100, spacing: 20, count: 4 }]);
  });

  test('bunching opens as info only after 10 cycles (5 min), per line+direction', async () => {
    const h = harness(createBunchingGapRule(config));
    await h.run(9, { headway: bunched });
    expect(await h.open()).toHaveLength(0);
    await h.run(1, { headway: bunched });
    const [a] = await h.open();
    expect(a).toMatchObject({
      severity: 'info', dedupeKey: 'rail.bunching_gap:line:RD:1', scope: { kind: 'line', id: 'RD' },
      title: 'Red Line (direction 1): bunched trains',
    });
    expect(a.details.bunching).toBe('trains RD10 & RD11 at circuits 20/24 (0.20× ideal spacing)');

    await h.run(4, { headway: even });
    expect(await h.open()).toHaveLength(0);
  });

  test('a gap over 2.5× is info; over 3× is warning', async () => {
    const h = harness(createBunchingGapRule(config));
    await h.run(10, { headway: gapped });
    expect((await h.open())[0].severity).toBe('info');
    await h.run(1, { headway: bigGap });
    expect((await h.open())[0]).toMatchObject({ severity: 'warning', title: 'Red Line (direction 1): gap in service' });
  });

  test('2× spacing does not fire at the default thresholds', async () => {
    const twoX = headway(trainPositions('RD', [10, 15, 20, 60]), routes); // 40/20 = 2.0
    const h = harness(createBunchingGapRule(config));
    await h.run(12, { headway: twoX });
    expect(await h.open()).toHaveLength(0);
  });

  test('outside service hours, or with too few trains, nothing fires', async () => {
    const h = harness(createBunchingGapRule(config));
    const threeAm = c => new Date(new Date('2026-12-12T08:00:00Z').getTime() + c * 30_000);
    await h.run(12, { headway: bunched }, HEALTHY, threeAm);
    const two = headway(trainPositions('RD', [20, 22]), routes);
    await h.run(12, { headway: two });
    expect(await h.all()).toHaveLength(0);
  });

  test('suppressed when rail feeds are stale', async () => {
    const h = harness(createBunchingGapRule(config));
    const r = await h.run(12, { headway: bunched }, { ...HEALTHY, railFeedFresh: false });
    expect(r.suppressed).toEqual(['rail.bunching_gap']);
  });
});

// ── rail.elevator_outage ─────────────────────────────────────────────────────

describe('rail.elevator_outage', () => {
  test('one info alert per elevator; an escalator with the same UnitName is ignored', async () => {
    const h = harness(createElevatorOutageRule(config));
    await h.run(2, { elevators: [outage('N07X01', 'N07'), outage('N07X01', 'N07', 'ESCALATOR'), outage('A01W03', 'A01', 'ESCALATOR')] });
    const open = await h.open();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      dedupeKey: 'rail.elevator_outage:unit:ELEVATOR:N07X01', severity: 'info',
      scope: { kind: 'station', id: 'N07' }, title: 'Elevator out at Metro Center',
    });
  });

  test('a station with 2 elevators out gets one station-scoped warning', async () => {
    const h = harness(createElevatorOutageRule(config));
    await h.run(2, { elevators: [outage('A01X01', 'A01'), outage('A01X02', 'A01'), outage('B05X01', 'B05')] });
    const open = await h.open();
    expect(open.filter(a => a.severity === 'info')).toHaveLength(3);
    const station = open.find(a => a.dedupeKey === 'rail.elevator_outage:station:A01');
    expect(station).toMatchObject({ severity: 'warning', title: '2 elevators out at Metro Center', scope: { kind: 'station', id: 'A01' } });
  });

  test('resolves only after 60 clear cycles (30 min)', async () => {
    const h = harness(createElevatorOutageRule(config));
    await h.run(2, { elevators: [outage('A01X01', 'A01')] });
    await h.run(59, { elevators: [] });
    expect(await h.open()).toHaveLength(1);
    await h.run(1, { elevators: [] });
    expect(await h.open()).toHaveLength(0);
  });

  test('a unit that flaps back within the resolve window keeps the same alert', async () => {
    const h = harness(createElevatorOutageRule(config));
    await h.run(2, { elevators: [outage('A01X01', 'A01')] });
    await h.run(20, { elevators: [] });
    await h.run(1, { elevators: [outage('A01X01', 'A01')] });
    expect(await h.all()).toHaveLength(1);
  });

  test('missing elevator data reads as "no data", not "all cleared"', async () => {
    const h = harness(createElevatorOutageRule(config));
    await h.run(2, { elevators: [outage('A01X01', 'A01')] });
    const r = await h.run(70, { elevators: [] }, { ...HEALTHY, railElevatorFeedFresh: false });
    expect(r.suppressed).toEqual(['rail.elevator_outage']);
    expect(await h.open()).toHaveLength(1);
  });
});

describe('rule registry', () => {
  test('registers feed_stale, the three schedule-health rules and the five rail rules with unique ids', () => {
    const ids = buildRules(config).map(r => r.id);
    expect(ids).toEqual([
      'system.feed_stale',
      'system.schedule_load_failed', 'system.schedule_match_degraded', 'system.schedule_expiring',
      'rail.missed_trips', 'rail.canceled_trips',
      'rail.line_on_time', 'rail.bunching_gap', 'rail.elevator_outage',
    ]);
  });

  test('every rail rule returns no findings when rail data is missing', async () => {
    for (const rule of buildRules(config).slice(1)) {
      expect(await rule.evaluate({ now: T0, data: { rail: null }, config })).toEqual([]);
    }
  });
});
