'use strict';

/**
 * Bus GTFS pending versions: a feed whose feed_start_date is in the future is held as
 * status 'pending' and swapped in at feed_start_date 00:00 America/New_York.
 * Every call passes an explicit `now` — no wall-clock dependence.
 */

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const AdmZip = require('adm-zip');

const GtfsVersion = require('../../models/GtfsVersion');
const GtfsTrip = require('../../models/GtfsTrip');

const {
  loadGtfsStatic,
  activatePendingIfDue,
  cleanupPreviousVersions,
  getBusMinStopTimes,
  computeActivateAt,
} = require('../../lib/gtfsStatic/loader');

// Transition timeline (all UTC; ET = UTC-5 in December)
const PUBLISH_NOW    = new Date('2026-12-06T20:00:00Z'); // Sun 3 PM ET
const ACTIVATE_AT    = new Date('2026-12-09T05:00:00Z'); // Wed 00:00 ET
const JUST_BEFORE    = new Date('2026-12-09T04:59:00Z');
const NEW_FEED_START = '20261209';
const OLD_FEED_START = '20261101';

const AGENCY = `agency_id,agency_name,agency_url,agency_timezone,agency_lang
1,WMATA,http://www.wmata.com,America/New_York,en
`;
const BUS_STOPS = `stop_id,stop_name,stop_lat,stop_lon,location_type,stop_code
1001,First Stop,38.9,-77.0,0,BUS_1001
1002,Second Stop,38.91,-77.01,0,BUS_1002
`;
const BUS_CALENDAR_DATES = `service_id,date,exception_type
WD,20261209,1
WD,20261210,1
`;

/**
 * @param {object} opts
 * @param {string} opts.feedStart     feed_start_date YYYYMMDD
 * @param {string} [opts.tripPrefix]  distinguishes trip_ids between versions
 * @param {number} [opts.routes=2]
 * @param {string} [opts.feedVersion]
 */
function buildZip({ feedStart, tripPrefix = 'old', routes = 2, feedVersion = 'v1', stopTimes = 6 }) {
  const routeIds = ['A11', 'B30', 'C21'].slice(0, routes);
  const zip = new AdmZip();
  zip.addFile('feed_info.txt', Buffer.from(
    'feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version\n' +
    `WMATA,http://www.wmata.com,en,${feedStart},20991231,${feedVersion}\n`));
  zip.addFile('agency.txt', Buffer.from(AGENCY));
  zip.addFile('routes.txt', Buffer.from(
    'route_id,agency_id,route_short_name,route_long_name,route_type\n' +
    routeIds.map(r => `${r},1,${r},Bus Route ${r},3`).join('\n') + '\n'));
  zip.addFile('stops.txt', Buffer.from(BUS_STOPS));
  zip.addFile('calendar_dates.txt', Buffer.from(BUS_CALENDAR_DATES));
  zip.addFile('trips.txt', Buffer.from(
    'route_id,service_id,trip_id,trip_headsign,direction_id\n' +
    routeIds.map((r, i) => `${r},WD,${tripPrefix}_${r}_1,Head ${i},${i % 2}`).join('\n') + '\n'));
  const st = ['trip_id,arrival_time,departure_time,stop_id,stop_sequence'];
  for (let i = 1; i <= stopTimes; i++) {
    const t = `08:${String(i).padStart(2, '0')}:00`;
    st.push(`${tripPrefix}_A11_1,${t},${t},1001,${i}`);
  }
  zip.addFile('timepoint_times.txt', Buffer.from(st.join('\n') + '\n'));
  return zip.toBuffer();
}

const BUS_OPTS = { mode: 'bus', minRoutes: 2, minStopTimeCount: 5 };
const load = (opts) => loadGtfsStatic({ ...BUS_OPTS, ...opts });

/** Load the current (already-effective) feed as the active version. */
async function loadActiveOldFeed() {
  const res = await load({ zipBuffer: buildZip({ feedStart: OLD_FEED_START }), now: PUBLISH_NOW });
  return res.newVersionId;
}

let mongod;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  const db = mongoose.connection.db;
  const collections = await db.listCollections().toArray();
  for (const c of collections) await db.dropCollection(c.name).catch(() => {});
});

describe('future-dated bus feed → pending', () => {
  it('is kept as pending with activateAt = feed_start_date 00:00 ET, not rejected', async () => {
    const activeId = await loadActiveOldFeed();

    const res = await load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' }),
      now: PUBLISH_NOW,
    });

    expect(res.pendingVersionId).toBeDefined();
    expect(res.newVersionId).toBeUndefined();
    expect(res.activateAt.toISOString()).toBe(ACTIVATE_AT.toISOString());

    const pending = await GtfsVersion.findById(res.pendingVersionId).lean();
    expect(pending.status).toBe('pending');
    expect(pending.feedDate).toBe(NEW_FEED_START);
    expect(pending.activateAt.toISOString()).toBe(ACTIVATE_AT.toISOString());
    expect(pending.meta.computedAt).not.toBeNull();
    expect(await GtfsTrip.countDocuments({ version: pending._id })).toBe(2);

    // The current active version is untouched until activateAt
    const active = await GtfsVersion.findOne({ mode: 'bus', status: 'active' }).lean();
    expect(active._id.toString()).toBe(activeId);
  });

  it('still rejects a future-dated feed that also fails another check (no pending written)', async () => {
    await loadActiveOldFeed();

    await expect(load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' }),
      minRoutes: 100,
      now: PUBLISH_NOW,
    })).rejects.toThrow(/Bus validation failed.*routes.*feed starts in the future/);

    expect(await GtfsVersion.countDocuments({ mode: 'bus', status: 'pending' })).toBe(0);
  });

  it('activates immediately when feed_start_date is today in ET (no pending)', async () => {
    // 2026-12-09T05:00Z is 00:00 ET on the start date
    const res = await load({ zipBuffer: buildZip({ feedStart: NEW_FEED_START }), now: ACTIVATE_AT });
    expect(res.newVersionId).toBeDefined();
    expect((await GtfsVersion.findById(res.newVersionId)).status).toBe('active');
  });

  it('a newer pending feed replaces the older pending one (at most one per mode)', async () => {
    await loadActiveOldFeed();
    const first = await load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new1', feedVersion: 'p1' }),
      now: PUBLISH_NOW,
    });
    const second = await load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new2', feedVersion: 'p2' }),
      now: new Date('2026-12-07T08:30:00Z'),
    });

    const pendings = await GtfsVersion.find({ mode: 'bus', status: 'pending' }).lean();
    expect(pendings).toHaveLength(1);
    expect(pendings[0]._id.toString()).toBe(second.pendingVersionId);
    expect(await GtfsVersion.findById(first.pendingVersionId)).toBeNull();
    expect(await GtfsTrip.countDocuments({ version: first.pendingVersionId })).toBe(0);
  });

  it('a failed newer feed does not destroy the existing pending version', async () => {
    await loadActiveOldFeed();
    const good = await load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'good' }),
      now: PUBLISH_NOW,
    });
    await expect(load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'bad', routes: 1 }),
      now: PUBLISH_NOW,
    })).rejects.toThrow('Bus validation failed');

    const pending = await GtfsVersion.findOne({ mode: 'bus', status: 'pending' }).lean();
    expect(pending._id.toString()).toBe(good.pendingVersionId);
  });
});

describe('hash check covers pending', () => {
  it('skips reload when the feed hash matches the pending version', async () => {
    await loadActiveOldFeed();
    const zipBuffer = buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' });
    await load({ zipBuffer, now: PUBLISH_NOW });
    const before = await GtfsVersion.countDocuments({ mode: 'bus' });

    const res = await load({ zipBuffer, now: new Date('2026-12-07T08:30:00Z') });

    expect(res).toEqual({ skipped: true });
    expect(await GtfsVersion.countDocuments({ mode: 'bus' })).toBe(before);
  });

  it('force=true still reloads a feed matching the pending hash', async () => {
    const zipBuffer = buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' });
    const first = await load({ zipBuffer, now: PUBLISH_NOW });
    const res = await load({ zipBuffer, now: PUBLISH_NOW, force: true });

    expect(res.skipped).toBeUndefined();
    expect(res.pendingVersionId).toBeDefined();
    expect(res.pendingVersionId).not.toBe(first.pendingVersionId);
    expect(await GtfsVersion.countDocuments({ mode: 'bus', status: 'pending' })).toBe(1);
  });
});

describe('activation demotes every other active version', () => {
  it('newest old active → previous, older leftovers → stale, and cleanup deletes stale', async () => {
    // Simulate the state Step 0 found: two versions of the mode both marked active
    const older = await GtfsVersion.create({
      feedHash: 'older', feedDate: '20261001', mode: 'bus', status: 'active',
      loadedAt: new Date('2026-11-01T00:00:00Z'),
    });
    await GtfsTrip.create({ version: older._id, tripId: 'x', routeId: 'A11', serviceId: 'WD', directionId: 0 });
    const newer = await GtfsVersion.create({
      feedHash: 'newer', feedDate: '20261101', mode: 'bus', status: 'active',
      loadedAt: new Date('2026-11-15T00:00:00Z'),
    });

    const { pendingVersionId } = await load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' }),
      now: PUBLISH_NOW,
    });
    await activatePendingIfDue('bus', { now: ACTIVATE_AT });

    expect((await GtfsVersion.findById(pendingVersionId).lean()).status).toBe('active');
    expect((await GtfsVersion.findById(newer._id).lean()).status).toBe('previous');
    expect((await GtfsVersion.findById(older._id).lean()).status).toBe('stale');
    expect(await GtfsVersion.countDocuments({ mode: 'bus', status: 'active' })).toBe(1);

    await cleanupPreviousVersions('bus');
    expect(await GtfsVersion.findById(older._id)).toBeNull();
    expect(await GtfsTrip.countDocuments({ version: older._id })).toBe(0);
  });

  it('records lastCheckedAt on the active version when the feed is unchanged', async () => {
    const zipBuffer = buildZip({ feedStart: OLD_FEED_START });
    const { newVersionId } = await load({ zipBuffer, now: PUBLISH_NOW });
    const checkAt = new Date('2026-12-07T08:00:00Z');

    expect(await load({ zipBuffer, now: checkAt })).toEqual({ skipped: true });
    const v = await GtfsVersion.findById(newVersionId).lean();
    expect(v.lastCheckedAt.toISOString()).toBe(checkAt.toISOString());
  });
});

describe('activatePendingIfDue', () => {
  it('is a no-op before activateAt and swaps at activateAt, retaining previous', async () => {
    const oldId = await loadActiveOldFeed();
    const { pendingVersionId } = await load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' }),
      now: PUBLISH_NOW,
    });

    expect(await activatePendingIfDue('bus', { now: JUST_BEFORE })).toEqual({ activated: false });
    expect((await GtfsVersion.findById(pendingVersionId)).status).toBe('pending');

    const res = await activatePendingIfDue('bus', { now: ACTIVATE_AT });
    expect(res).toEqual({ activated: true, versionId: pendingVersionId });

    const newActive = await GtfsVersion.findById(pendingVersionId).lean();
    expect(newActive.status).toBe('active');
    expect(newActive.activateAt).toBeNull();

    const prev = await GtfsVersion.findById(oldId).lean();
    expect(prev.status).toBe('previous');
    expect(prev.previousSince.toISOString()).toBe(ACTIVATE_AT.toISOString());
    expect(prev.lastMatchAt).toBeNull();
    // Previous data retained for in-flight RT trips
    expect(await GtfsTrip.countDocuments({ version: oldId })).toBe(2);

    expect(await GtfsVersion.countDocuments({ mode: 'bus', status: 'active' })).toBe(1);
  });

  it('is idempotent — a second call after activation does nothing', async () => {
    await loadActiveOldFeed();
    await load({ zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' }), now: PUBLISH_NOW });

    await activatePendingIfDue('bus', { now: ACTIVATE_AT });
    const second = await activatePendingIfDue('bus', { now: new Date('2026-12-09T05:01:00Z') });

    expect(second).toEqual({ activated: false });
    expect(await GtfsVersion.countDocuments({ mode: 'bus', status: 'active' })).toBe(1);
    expect(await GtfsVersion.countDocuments({ mode: 'bus', status: 'previous' })).toBe(1);
  });

  it('concurrent callers swap exactly once', async () => {
    await loadActiveOldFeed();
    await load({ zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' }), now: PUBLISH_NOW });

    const results = await Promise.all([
      activatePendingIfDue('bus', { now: ACTIVATE_AT }),
      activatePendingIfDue('bus', { now: ACTIVATE_AT }),
    ]);
    expect(results.filter(r => r.activated)).toHaveLength(1);
    expect(await GtfsVersion.countDocuments({ mode: 'bus', status: 'active' })).toBe(1);
  });

  it('does not touch rail', async () => {
    await GtfsVersion.create({
      feedHash: 'rail-x', feedDate: OLD_FEED_START, mode: 'rail', status: 'active',
    });
    await load({ zipBuffer: buildZip({ feedStart: NEW_FEED_START }), now: PUBLISH_NOW });

    await activatePendingIfDue('bus', { now: ACTIVATE_AT });
    expect(await GtfsVersion.countDocuments({ mode: 'rail', status: 'active' })).toBe(1);
    expect(await activatePendingIfDue('rail', { now: ACTIVATE_AT })).toEqual({ activated: false });
  });

  it('pending version survives a restart and is activated by a fresh process', async () => {
    const oldId = await loadActiveOldFeed();
    const { pendingVersionId } = await load({
      zipBuffer: buildZip({ feedStart: NEW_FEED_START, tripPrefix: 'new' }),
      now: PUBLISH_NOW,
    });

    // Simulate a restart: drop the connection and load a fresh module graph
    await mongoose.disconnect();
    let freshMongoose;
    let freshLoader;
    jest.isolateModules(() => {
      freshMongoose = require('mongoose');
      freshLoader = require('../../lib/gtfsStatic/loader');
    });
    await freshMongoose.connect(mongod.getUri());
    try {
      expect(await freshLoader.activatePendingIfDue('bus', { now: JUST_BEFORE })).toEqual({ activated: false });
      expect(await freshLoader.activatePendingIfDue('bus', { now: new Date('2026-12-09T07:15:00Z') }))
        .toEqual({ activated: true, versionId: pendingVersionId });
    } finally {
      await freshMongoose.disconnect();
      await mongoose.connect(mongod.getUri());
    }

    expect((await GtfsVersion.findById(pendingVersionId)).status).toBe('active');
    expect((await GtfsVersion.findById(oldId)).status).toBe('previous');
  });
});

describe('computeActivateAt (DST)', () => {
  it.each([
    ['20261209', '2026-12-09T05:00:00.000Z'], // EST
    ['20260708', '2026-07-08T04:00:00.000Z'], // EDT
    ['20260308', '2026-03-08T05:00:00.000Z'], // spring-forward day: midnight is still EST
    ['20261101', '2026-11-01T04:00:00.000Z'], // fall-back day: midnight is still EDT
  ])('%s → %s', (feedDate, iso) => {
    expect(computeActivateAt(feedDate).toISOString()).toBe(iso);
  });
});

describe('GTFS_BUS_MIN_STOP_TIMES (optional override)', () => {
  let warnSpy;
  beforeEach(() => { warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => {
    warnSpy.mockRestore();
    delete process.env.GTFS_BUS_MIN_STOP_TIMES;
  });

  it('is null when unset or empty, so the relative rule applies', () => {
    expect(getBusMinStopTimes({})).toBeNull();
    expect(getBusMinStopTimes({ GTFS_BUS_MIN_STOP_TIMES: '' })).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('uses a valid positive integer', () => {
    expect(getBusMinStopTimes({ GTFS_BUS_MIN_STOP_TIMES: '250000' })).toBe(250000);
  });

  it.each(['abc', '-1', '0', '1.5'])('ignores %p with a warning', (raw) => {
    expect(getBusMinStopTimes({ GTFS_BUS_MIN_STOP_TIMES: raw })).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('GTFS_BUS_MIN_STOP_TIMES'));
  });

  it('the loader reads the env var when minStopTimeCount is not passed', async () => {
    const zipBuffer = buildZip({ feedStart: OLD_FEED_START });

    // Fixture has 6 stop_times: a threshold of 7 rejects…
    process.env.GTFS_BUS_MIN_STOP_TIMES = '7';
    await expect(loadGtfsStatic({ mode: 'bus', minRoutes: 2, zipBuffer, now: PUBLISH_NOW }))
      .rejects.toThrow(/only 6 stop_times \(threshold: 7, override/);

    // …and a threshold of 6 accepts
    process.env.GTFS_BUS_MIN_STOP_TIMES = '6';
    const res = await loadGtfsStatic({ mode: 'bus', minRoutes: 2, zipBuffer, now: PUBLISH_NOW });
    expect(res.newVersionId).toBeDefined();
  });
});

describe('relative stop_times threshold', () => {
  let logSpy;
  beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => logSpy.mockRestore());

  // No minStopTimeCount and no env var → the relative rule (or floor) applies
  const loadRelative = opts => loadGtfsStatic({ mode: 'bus', minRoutes: 2, now: PUBLISH_NOW, ...opts });
  const ruleLog = () => logSpy.mock.calls.map(c => String(c[0])).filter(l => l.includes('stop_times check'));

  it('needs ≥ 50% of the active version: fails just below, passes at exactly 50%', async () => {
    await loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START, stopTimes: 10 }), minStopTimeFloor: 1 });

    await expect(loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START, tripPrefix: 'a', stopTimes: 4 }) }))
      .rejects.toThrow(/only 4 stop_times \(threshold: 5, relative: 50% of active 10\)/);

    const res = await loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START, tripPrefix: 'b', stopTimes: 5 }) });
    expect(res.newVersionId).toBeDefined();
    expect(ruleLog().at(-1)).toMatch(/bus stop_times check: 5 ≥ 5 \(relative: 50% of active 10\) — ok/);
  });

  it('a smaller feed passes when it is a legitimate share of the active one (format change)', async () => {
    await loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START, stopTimes: 14 }), minStopTimeFloor: 1 });
    // 14 → 10 is ~71%, the shape of the 2026-12 feed change (680k → 481k)
    const res = await loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START, tripPrefix: 'n', stopTimes: 10 }) });
    expect(res.newVersionId).toBeDefined();
  });

  it('uses the 100000 floor when there is no active version', async () => {
    await expect(loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START }) }))
      .rejects.toThrow(/only 6 stop_times \(threshold: 100000, floor: no active version\)/);
  });

  it('the floor is overridable (tests/ops) and its use is logged', async () => {
    const res = await loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START }), minStopTimeFloor: 6 });
    expect(res.newVersionId).toBeDefined();
    expect(ruleLog().at(-1)).toMatch(/bus stop_times check: 6 ≥ 6 \(floor: no active version\) — ok/);
  });

  it('an explicit override wins over the relative rule and is logged as such', async () => {
    await loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START, stopTimes: 10 }), minStopTimeFloor: 1 });
    // 3 < 50% of 10, but the explicit override (3) applies instead
    const res = await loadRelative({ zipBuffer: buildZip({ feedStart: OLD_FEED_START, tripPrefix: 'o', stopTimes: 3 }), minStopTimeCount: 3 });
    expect(res.newVersionId).toBeDefined();
    expect(ruleLog().at(-1)).toMatch(/3 ≥ 3 \(override/);
  });
});
