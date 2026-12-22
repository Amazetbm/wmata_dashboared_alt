'use strict';

const router = require('express').Router();
const { DateTime } = require('luxon');

const GtfsVersion = require('../models/GtfsVersion');
const GtfsStop = require('../models/GtfsStop');
const GtfsTrip = require('../models/GtfsTrip');
const GtfsStopTime = require('../models/GtfsStopTime');
const GtfsRoute = require('../models/GtfsRoute');
const {
  getActiveVersionId,
  getActiveServiceIds,
  getScheduledDepartures,
} = require('../lib/gtfsStatic/schedule');
const { loadGtfsStatic, isLoadInProgress } = require('../lib/gtfsStatic/loader');
const { getAttemptSummary } = require('../lib/gtfsStatic/loadAttempts');

const DISABLED_RESP = { error: 'Schedule feature disabled' };

const isEnabled    = () => process.env.GTFS_RAIL_SCHEDULE === 'true';
const isBusEnabled = () => process.env.GTFS_BUS_SCHEDULE  === 'true';

function todayEastern() {
  return DateTime.now().setZone('America/New_York').toFormat('yyyy-MM-dd');
}

function isoDate(yyyymmdd) {
  if (!yyyymmdd) return null;
  return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
}

/** Status summary for a pending (future-dated) bus version, or null. */
async function buildPendingStatus(pending) {
  if (!pending) return null;
  const metaReady = !!pending.meta?.computedAt;
  const tripCount = await GtfsTrip.countDocuments({ version: pending._id });
  return {
    feedVersion: metaReady ? (pending.meta.feedVersion || null) : null,
    feedDate: isoDate(pending.feedDate),
    activateAt: pending.activateAt,
    loadedAt: pending.loadedAt,
    routeCount: metaReady ? pending.meta.routeCount : null,
    tripCount,
    timepointStopTimeCount: metaReady ? pending.meta.stopTimeCount : null,
    serviceDateRange: metaReady ? {
      start: isoDate(pending.meta.serviceDateRange?.start),
      end:   isoDate(pending.meta.serviceDateRange?.end),
    } : null,
  };
}

/** feed_end_date as ISO, falling back to the service range end for versions loaded before it was stored. */
const feedEndIso = v => isoDate(v.feedEndDate || v.meta?.serviceDateRange?.end || null);

/**
 * GET /api/schedule/status
 * Returns feature flag state plus basic stats about the loaded feed, and per mode the latest
 * load attempt and latest successful one (GtfsLoadAttempt) so a stalled loader is visible.
 */
router.get('/status', async (req, res) => {
  if (!isEnabled()) return res.status(503).json(DISABLED_RESP);

  try {
    const [version, prevVersion, busVersion, busPrevVersion, busPendingVersion] = await Promise.all([
      GtfsVersion.findOne({ status: 'active', mode: 'rail' }).sort({ loadedAt: -1 }).lean(),
      GtfsVersion.findOne({ status: 'previous', mode: 'rail' }, { feedDate: 1, loadedAt: 1, previousSince: 1 }).lean(),
      isBusEnabled()
        ? GtfsVersion.findOne({ status: 'active', mode: 'bus' }).sort({ loadedAt: -1 }).lean()
        : Promise.resolve(null),
      isBusEnabled()
        ? GtfsVersion.findOne({ status: 'previous', mode: 'bus' },
            { feedDate: 1, loadedAt: 1, previousSince: 1 }).lean()
        : Promise.resolve(null),
      isBusEnabled()
        ? GtfsVersion.findOne({ status: 'pending', mode: 'bus' }).sort({ loadedAt: -1 }).lean()
        : Promise.resolve(null),
    ]);
    const [railAttempts, busAttempts] = await Promise.all([
      getAttemptSummary('rail'),
      isBusEnabled() ? getAttemptSummary('bus') : Promise.resolve(null),
    ]);
    if (!version) {
      return res.json({ enabled: true, loaded: false, ...railAttempts });
    }

    const [stopCount, tripCount, serviceIdsResult] = await Promise.all([
      GtfsStop.countDocuments({ version: version._id }),
      GtfsTrip.countDocuments({ version: version._id }),
      getActiveServiceIds(todayEastern(), version._id).then(ids => ({ ok: true, value: ids })).catch(() => ({ ok: false })),
    ]);

    const coversToday = serviceIdsResult.ok ? serviceIdsResult.value.length > 0 : false;
    const metaReady = !!version.meta?.computedAt;
    const mappedCount = version.meta?.stationsMappedCount ?? 0;
    const stationsMapped = { mapped: mappedCount, total: mappedCount };

    // Build bus status object
    let busObj;
    const busPending = isBusEnabled() ? await buildPendingStatus(busPendingVersion) : null;
    if (!isBusEnabled()) {
      busObj = { enabled: false };
    } else if (!busVersion) {
      busObj = { enabled: true, loaded: false, pending: busPending, ...busAttempts };
    } else {
      const [busTripCount, busServiceResult] = await Promise.all([
        GtfsTrip.countDocuments({ version: busVersion._id }),
        getActiveServiceIds(todayEastern(), busVersion._id).then(ids => ({ ok: true, value: ids })).catch(() => ({ ok: false })),
      ]);
      const busMetaReady = !!busVersion.meta?.computedAt;
      busObj = {
        enabled: true,
        loaded: true,
        feedVersion: busMetaReady ? (busVersion.meta.feedVersion || null) : null,
        feedDate: isoDate(busVersion.feedDate),
        feedEndDate: feedEndIso(busVersion),
        loadedAt: busVersion.loadedAt,
        routeCount: busMetaReady ? busVersion.meta.routeCount : null,
        tripCount: busTripCount,
        timepointStopTimeCount: busMetaReady ? busVersion.meta.stopTimeCount : null,
        serviceDateRange: busMetaReady ? {
          start: isoDate(busVersion.meta.serviceDateRange?.start),
          end:   isoDate(busVersion.meta.serviceDateRange?.end),
        } : null,
        coversToday: busServiceResult.ok ? busServiceResult.value.length > 0 : false,
        previousVersion: busPrevVersion
          ? { feedDate: busPrevVersion.feedDate, loadedAt: busPrevVersion.loadedAt,
              previousSince: busPrevVersion.previousSince }
          : null,
        pending: busPending,
        ...busAttempts,
      };
    }

    return res.json({
      enabled: true,
      loaded: true,
      feedDate: version.feedDate,
      feedEndDate: feedEndIso(version),
      loadedAt: version.loadedAt,
      feedVersion:    metaReady ? { id: version._id.toString(), gtfs: version.meta.feedVersion || null } : null,
      routeCount:     metaReady ? version.meta.routeCount  : null,
      stopCount,
      stopTimeCount:  metaReady ? version.meta.stopTimeCount  : null,
      frequencyCount: metaReady ? version.meta.frequencyCount : null,
      tripCount,
      serviceIdCount: metaReady ? version.meta.serviceIdCount : null,
      serviceDateRange: metaReady ? {
        start: isoDate(version.meta.serviceDateRange?.start),
        end:   isoDate(version.meta.serviceDateRange?.end),
      } : null,
      coversToday,
      stationsMapped: metaReady ? stationsMapped : null,
      previousVersion: prevVersion
        ? { feedDate: prevVersion.feedDate, loadedAt: prevVersion.loadedAt, previousSince: prevVersion.previousSince }
        : null,
      ...railAttempts,
      bus: busObj,
    });
  } catch (err) {
    console.error('[schedule/status]', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/schedule/station/:code
 * Returns scheduled departures at a station for a given date.
 * Query: ?date=YYYY-MM-DD  (defaults to today Eastern)
 */
router.get('/station/:code', async (req, res) => {
  if (!isEnabled()) return res.status(503).json(DISABLED_RESP);

  const { code } = req.params;
  const { date } = req.query;

  // Validate date if provided
  let localDate;
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }
    localDate = date;
  } else {
    localDate = todayEastern();
  }

  try {
    const vid = await getActiveVersionId();
    if (!vid) {
      return res.json({
        station: { code, name: null },
        departures: [],
      });
    }

    // Check station exists — prefer locationType:1 (station) over 0 (platform).
    // Transfer stations (e.g. A01/C01) share one STN_ record; the secondary code
    // (C01) is only found as a platform stop (locationType:0).
    const stationStop = await GtfsStop.findOne({
      version: vid,
      wmataCode: code.toUpperCase(),
      locationType: { $in: [0, 1] },
    }).sort({ locationType: -1 }).lean();

    if (!stationStop) {
      return res.status(404).json({ error: `Station ${code} not found` });
    }

    // For platform stops, use the parent station name if available
    let stationName = stationStop.stopName;
    if (stationStop.locationType === 0 && stationStop.parentStation) {
      const parent = await GtfsStop.findOne({
        version: vid,
        stopId: stationStop.parentStation,
      }).lean();
      if (parent?.stopName) stationName = parent.stopName;
    }

    let departures = await getScheduledDepartures(code.toUpperCase(), localDate, vid);

    // Optional window filter: ?minutes=N returns only departures in the next N minutes
    const minutes = req.query.minutes != null ? parseInt(req.query.minutes, 10) : null;
    if (minutes != null && !isNaN(minutes) && minutes >= 0) {
      const nowEt = DateTime.now().setZone('America/New_York');
      const nowSec = nowEt.hour * 3600 + nowEt.minute * 60 + nowEt.second;
      const windowEnd = nowSec + minutes * 60;
      departures = departures.filter(d => d.departureSec >= nowSec && d.departureSec <= windowEnd);
    }

    return res.json({
      station: { code: code.toUpperCase(), name: stationName },
      departures: departures.map(d => ({
        tripId: d.tripId,
        lineCode: d.lineCode,
        headsign: d.headsign,
        direction: d.direction,
        departureSec: d.departureSec,
        departureTime: d.departureTimeUtc.toISOString(),
      })),
    });
  } catch (err) {
    console.error('[schedule/station]', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/schedule/reload[?mode=rail|bus]
 * Trigger a forced reload of a GTFS static feed (dev/ops tool); mode defaults to rail.
 * Fire-and-forget — returns immediately while the load runs in the background.
 * Rail requires GTFS_RAIL_SCHEDULE=true; bus requires GTFS_BUS_SCHEDULE=true.
 * 409 while a load for the same mode is already running (reload, cron or startup).
 */
router.post('/reload', (req, res) => {
  const mode = req.query.mode ?? 'rail';
  if (mode !== 'rail' && mode !== 'bus') {
    return res.status(400).json({ error: "mode must be 'rail' or 'bus'" });
  }
  if (mode === 'rail' && !isEnabled()) return res.status(503).json(DISABLED_RESP);
  if (mode === 'bus' && !isBusEnabled()) return res.status(503).json({ error: 'Bus schedule feature disabled' });
  if (isLoadInProgress(mode)) {
    return res.status(409).json({ error: `A ${mode} schedule load is already in progress`, mode });
  }
  loadGtfsStatic({ mode, force: true, trigger: 'manual' })
    .then(r => console.log(`[schedule/reload] ${mode} complete:`, r))
    .catch(err => console.error(`[schedule/reload] ${mode} failed:`, err.message));
  return res.json({ message: 'Reload triggered', mode });
});

/**
 * GET /api/schedule/bus/routes
 * Returns the list of active bus routes for the route filter dropdown.
 */
router.get('/bus/routes', async (req, res) => {
  if (!isBusEnabled()) return res.status(503).json({ error: 'Bus schedule feature disabled' });

  try {
    const busVersion = await GtfsVersion.findOne({ status: 'active', mode: 'bus' }).lean();
    if (!busVersion) {
      return res.status(503).json({ error: 'No active bus GTFS version loaded' });
    }

    const routes = await GtfsRoute.find(
      { version: busVersion._id },
      { routeId: 1, lineCode: 1, longName: 1, _id: 0 },
    ).sort({ routeId: 1 }).lean();

    return res.json(routes.map(r => ({
      routeId:   r.routeId,
      shortName: r.lineCode,
      longName:  r.longName ?? '',
    })));
  } catch (err) {
    console.error('[schedule/bus/routes]', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
