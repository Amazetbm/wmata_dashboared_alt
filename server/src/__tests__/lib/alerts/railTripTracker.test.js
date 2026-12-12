'use strict';
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const RailTripObservation = require('../../../models/RailTripObservation');
const AlertTrackerState = require('../../../models/AlertTrackerState');
const {
  createRailTripTracker, versionsByServiceDate, classifyTrips, canceledByLine,
} = require('../../../lib/alerts/railTripTracker');
const { buildRailContext } = require('../../../lib/alerts/railContext');

let mongod;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await RailTripObservation.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
afterEach(async () => {
  await RailTripObservation.deleteMany({});
  await AlertTrackerState.deleteMany({});
});

const silent = { log: () => {}, warn: () => {}, error: () => {} };
const newTracker = () => createRailTripTracker({
  Observation: RailTripObservation, TrackerState: AlertTrackerState, logger: silent,
});

// Friday 2026-12-11, PM rush (EST = UTC−5)
const T0 = new Date('2026-12-11T22:00:00Z'); // 17:00 ET
const at = min => new Date(T0.getTime() + min * 60000);
const CFG = { lateStartGraceMin: 5, missedGraceMin: 10, tripWindowMin: 60 };

function rt(tripId, { train = null, sr = 0, line = 'YL', date = '20261211', version = 'V2' } = {}) {
  return { tripId, startDate: date, lineCode: line, trainId: train, scheduleRelationship: sr, matchedVersionId: version };
}

function win(tripId, startMin, endMin, { line = 'YL', date = '2026-12-11', headsign = 'Greenbelt', dir = 0 } = {}) {
  return {
    key: `${tripId}|${date.replace(/-/g, '')}`, tripId, serviceDate: date, lineCode: line,
    directionId: dir, headsign, start: at(startMin), end: at(endMin),
  };
}

describe('railTripTracker persistence', () => {
  test('merges cycles with $min/$max and writes one doc per trip', async () => {
    const tracker = newTracker();
    await tracker.record([rt('A')], at(0));
    await tracker.record([rt('A', { train: '508' })], at(0.5));
    await tracker.record([rt('A', { train: '508' })], at(1));

    const docs = await RailTripObservation.find({}).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ serviceDate: '20261211', tripId: 'A', versionId: 'V2', lineCode: 'YL' });
    expect(docs[0].firstSeenAt).toEqual(at(0));
    expect(docs[0].lastSeenAt).toEqual(at(1));
    expect(docs[0].firstVehicleAt).toEqual(at(0.5));
    expect(docs[0].canceledAt ?? null).toBeNull();
  });

  test('a train assigned after the first sighting is recorded even across instances', async () => {
    // Regression: schema defaults on upsert inserted firstVehicleAt: null, and $min never replaces null
    await newTracker().record([rt('B')], at(0));
    await newTracker().record([rt('B', { train: '412' })], at(0.5));
    const doc = await RailTripObservation.findOne({ tripId: 'B' }).lean();
    expect(doc.firstVehicleAt).toEqual(at(0.5));
  });

  test('restart reloads observations, so an already-served trip is not missed', async () => {
    const first = newTracker();
    await first.record([rt('A', { train: '508' })], at(0));

    const restarted = newTracker();
    await restarted.ensureLoaded(at(1));
    const o = restarted.observations().get('A|20261211');
    expect(o.firstVehicleAt).toEqual(at(0));
  });

  test('coverage survives a quick restart (≤ 2 min since the last cycle)', async () => {
    const first = newTracker();
    await first.record([rt('A')], at(0));
    await first.record([rt('A')], at(0.5));

    const restarted = newTracker();
    await restarted.record([rt('A')], at(2)); // 90 s after the last cycle
    expect(restarted.coverageStart).toEqual(at(0));
  });

  test('coverage resets after a long restart or a long gap between cycles', async () => {
    const first = newTracker();
    await first.record([rt('A')], at(0));

    const restarted = newTracker();
    await restarted.record([rt('A')], at(5)); // 5 min down
    expect(restarted.coverageStart).toEqual(at(5));

    await restarted.record([rt('A')], at(5.5));
    expect(restarted.coverageStart).toEqual(at(5));
    await restarted.record([rt('A')], at(9)); // 3.5 min gap
    expect(restarted.coverageStart).toEqual(at(9));
  });

  test('records CANCELED once, keeping the first time', async () => {
    const tracker = newTracker();
    await tracker.record([rt('C', { sr: 3 })], at(0));
    await tracker.record([rt('C', { sr: 3 })], at(1));
    const doc = await RailTripObservation.findOne({ tripId: 'C' }).lean();
    expect(doc.canceledAt).toEqual(at(0));
  });
});

describe('classifyTrips', () => {
  const obsMap = entries => new Map(entries.map(o => [`${o.tripId}|20261211`, { serviceDate: '20261211', ...o }]));

  test('missed = never had a train by end + grace; late = no train by start + grace', () => {
    const windows = [
      win('SERVED', 5, 40),     // train on time
      win('LATE', 5, 40),       // train 9 min after start
      win('MISSED', 5, 40),     // listed, never a train
      win('GHOST', 5, 40),      // never even listed
      win('PENDING', 30, 80),   // end + grace still in the future
    ];
    const observations = obsMap([
      { tripId: 'SERVED', firstVehicleAt: at(3) },
      { tripId: 'LATE', firstVehicleAt: at(14) },
      { tripId: 'MISSED', firstVehicleAt: null },
      { tripId: 'PENDING', firstVehicleAt: null },
    ]);

    const out = classifyTrips({ windows, observations, now: at(55), coverageStart: at(0), cfg: CFG });
    expect(out.YL.missed.map(t => t.tripId).sort()).toEqual(['GHOST', 'MISSED']);
    expect(out.YL.missed.find(t => t.tripId === 'GHOST').listed).toBe(false);
    expect(out.YL.eligible).toBe(4);
    // PENDING has no train 5 min after its start, so it's a late start (not yet missed)
    expect(out.YL.late.map(t => t.tripId).sort()).toEqual(['LATE', 'PENDING']);
  });

  test('trips that started before coverage (+2 min) are not judged', () => {
    const windows = [win('EARLY', 1, 30), win('OK', 3, 30)];
    const out = classifyTrips({ windows, observations: new Map(), now: at(45), coverageStart: at(0), cfg: CFG });
    expect(out.YL.missed.map(t => t.tripId)).toEqual(['OK']);
  });

  test('missed deadlines older than the window drop out of the count', () => {
    const windows = [win('OLD', 5, 20)]; // deadline at 30
    const out = classifyTrips({ windows, observations: new Map(), now: at(91), coverageStart: at(0), cfg: CFG });
    expect(out.YL.missed).toEqual([]);
    expect(out.YL.eligible).toBe(0);
  });

  test('canceled trips are excluded from missed and late', () => {
    const windows = [win('C', 5, 30)];
    const observations = obsMap([{ tripId: 'C', canceledAt: at(1) }]);
    const out = classifyTrips({ windows, observations, now: at(50), coverageStart: at(0), cfg: CFG });
    expect(out.YL).toBeUndefined();
  });

  test('no coverage yet → nothing judged', () => {
    const out = classifyTrips({ windows: [win('X', 5, 30)], observations: new Map(), now: at(50), coverageStart: null, cfg: CFG });
    expect(out).toEqual({});
  });
});

describe('canceledByLine', () => {
  test('counts CANCELED trips first marked within the window, by line', () => {
    const observations = new Map([
      ['A|20261211', { tripId: 'A', serviceDate: '20261211', lineCode: 'GR', canceledAt: at(10) }],
      ['B|20261211', { tripId: 'B', serviceDate: '20261211', lineCode: 'GR', canceledAt: at(-90) }], // too old
      ['C|20261211', { tripId: 'C', serviceDate: '20261211', lineCode: 'RD', canceledAt: null }],
    ]);
    const out = canceledByLine({ observations, now: at(30), cfg: CFG });
    expect(Object.keys(out)).toEqual(['GR']);
    expect(out.GR.map(t => t.tripId)).toEqual(['A']);
  });
});

describe('versionsByServiceDate', () => {
  test('majority matched version per service date', () => {
    const o = (tripId, serviceDate, versionId) => [`${tripId}|${serviceDate}`, { tripId, serviceDate, versionId }];
    const observations = new Map([
      o('a', '20261210', 'OLD'), o('b', '20261210', 'OLD'), o('c', '20261210', 'NEW'),
      o('d', '20261211', 'NEW'), o('e', '20261211', null),
    ]);
    expect(versionsByServiceDate(observations)).toEqual(new Map([['20261210', 'OLD'], ['20261211', 'NEW']]));
  });
});

describe('buildRailContext — evening feed swap', () => {
  // 23:30 ET on the 11th. Yesterday's after-midnight service (date 10th) and today's (11th)
  // run on different versions: RT trips for the 10th still match OLD, the 11th match NEW.
  const NOW = new Date('2026-12-12T04:30:00Z');
  const m = min => new Date(NOW.getTime() + min * 60000);

  test('each service date is judged against the version its RT trips match — no false misses', async () => {
    const tracker = newTracker();
    const calls = [];
    const windowsFor = {
      '2026-12-10|OLD': [{ key: 'OLD_1|20261210', tripId: 'OLD_1', serviceDate: '2026-12-10', lineCode: 'RD', start: m(-40), end: m(-15) }],
      '2026-12-11|NEW': [{ key: 'NEW_1|20261211', tripId: 'NEW_1', serviceDate: '2026-12-11', lineCode: 'RD', start: m(-40), end: m(-15) }],
      // What the wrong version would expect — never observed, so it WOULD look missed:
      '2026-12-10|NEW': [{ key: 'NEW_X|20261210', tripId: 'NEW_X', serviceDate: '2026-12-10', lineCode: 'RD', start: m(-40), end: m(-15) }],
    };
    const getTripWindows = async (mode, date, [vid]) => { calls.push(`${date}|${vid}`); return windowsFor[`${date}|${vid}`] ?? []; };

    // Watched from an hour ago; both trips got trains
    for (let i = -60; i <= 0; i++) {
      await tracker.record([
        rt('OLD_1', { line: 'RD', date: '20261210', version: 'OLD', train: i >= -42 ? '201' : null }),
        rt('NEW_1', { line: 'RD', date: '20261211', version: 'NEW', train: i >= -42 ? '202' : null }),
      ], m(i));
    }

    const ctx = await buildRailContext({ trips: null }, NOW, { tracker, getTripWindows, cfg: CFG });
    expect(calls.sort()).toEqual(['2026-12-10|OLD', '2026-12-11|NEW']);
    expect(ctx.tripStatus.RD.missed).toEqual([]);
    expect(ctx.tripStatus.RD.eligible).toBe(2);
  });
});
