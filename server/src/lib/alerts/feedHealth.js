'use strict';

/**
 * In-memory freshness registry for the feeds the poller fetches.
 * The poller calls record() on each successful fetch/decode; alert rules and
 * health checks read ageSec() with an injected `now`.
 */
const FEEDS = [
  'trainPositions',
  'railTripUpdates',
  'busTripUpdates',
  'railVehiclePositions',
  'busVehiclePositions',
  'elevatorIncidents',
];

function createFeedHealth(startedAt = new Date()) {
  const entries = new Map();

  return {
    startedAt,

    /** @param {string} feed  @param {{ fetchedAt: Date, feedTimestamp?: Date|null }} info */
    record(feed, { fetchedAt, feedTimestamp = null }) {
      entries.set(feed, { fetchedAt, feedTimestamp });
    },

    /** Latest data time: the feed's own header timestamp when known, else the fetch time. */
    lastDataAt(feed) {
      const e = entries.get(feed);
      if (!e) return null;
      return e.feedTimestamp ?? e.fetchedAt;
    },

    /** Age in seconds; before any data arrives, measured from startedAt so a fresh boot doesn't alert. */
    ageSec(feed, now) {
      const at = this.lastDataAt(feed) ?? startedAt;
      return Math.max(0, (now.getTime() - new Date(at).getTime()) / 1000);
    },

    snapshot() {
      return Object.fromEntries(FEEDS.map(f => [f, entries.get(f) ?? null]));
    },

    reset() {
      entries.clear();
    },
  };
}

// Process-wide singleton used by the poller.
const feedHealth = createFeedHealth();

module.exports = { FEEDS, createFeedHealth, feedHealth };
