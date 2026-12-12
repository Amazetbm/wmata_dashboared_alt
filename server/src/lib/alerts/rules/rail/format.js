'use strict';
const { DateTime } = require('luxon');

const LINE_NAMES = { RD: 'Red', BL: 'Blue', OR: 'Orange', SV: 'Silver', YL: 'Yellow', GR: 'Green' };

const lineName = code => `${LINE_NAMES[code] ?? code} Line`;

/** "17:30" in Eastern time — riders think Eastern, snapshots are UTC. */
const etTime = d => DateTime.fromJSDate(new Date(d), { zone: 'America/New_York' }).toFormat('HH:mm');

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "11836453_20797 to Greenbelt 17:30–18:21; …" capped at `max`, with "+N more". */
function tripList(trips, max = 8) {
  if (!trips.length) return '—';
  const shown = trips.slice(0, max).map(t =>
    `${t.tripId}${t.headsign ? ` to ${t.headsign}` : ''}${t.start ? ` ${etTime(t.start)}–${etTime(t.end)}` : ''}`);
  if (trips.length > max) shown.push(`+${trips.length - max} more`);
  return shown.join('; ');
}

module.exports = { LINE_NAMES, lineName, etTime, plural, tripList };
