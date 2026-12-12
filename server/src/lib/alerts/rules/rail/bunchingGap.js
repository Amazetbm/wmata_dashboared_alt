'use strict';
const { isServiceHours } = require('../../../serviceHours');
const { lineName } = require('./format');

/**
 * Worst bunching and worst gap on one track, as ratios of consecutive-train spacing to the
 * ideal spacing (routeLength / (n + 1), the same spacing the headway adherence model uses).
 * Pure.
 *
 * @param {Array<{ trainId, currentSeq }>} trains  trains on one line+direction
 * @param {number} spacing
 */
function trackSpacing(trains, spacing) {
  const sorted = [...trains].sort((a, b) => a.currentSeq - b.currentSeq);
  let bunch = null;
  let gap = null;
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1];
    const b = sorted[i];
    const ratio = (b.currentSeq - a.currentSeq) / spacing;
    const pair = { trains: [a.trainId, b.trainId], seqs: [a.currentSeq, b.currentSeq], ratio };
    if (!bunch || ratio < bunch.ratio) bunch = pair;
    if (!gap || ratio > gap.ratio) gap = pair;
  }
  return { bunch, gap };
}

const describePair = p =>
  `trains ${p.trains[0]} & ${p.trains[1]} at circuits ${p.seqs[0]}/${p.seqs[1]} (${p.ratio.toFixed(2)}× ideal spacing)`;

/**
 * rail.bunching_gap — per line + direction, from the headway adherence result. Fires when any
 * consecutive pair is closer than ALERT_RAIL_BUNCH_RATIO × ideal spacing or farther than
 * ALERT_RAIL_GAP_RATIO ×, sustained ALERT_RAIL_HEADWAY_OPEN_CYCLES cycles. Info; warning when a
 * gap exceeds ALERT_RAIL_GAP_CRIT_RATIO ×. Service hours only.
 *
 * Step 0: 2× gaps fired on ~2.2 tracks every cycle; 2.5× / 0.25 sustained 5 min gave
 * ~1.2 alerts/hr each across the network in rush hours.
 */
function createBunchingGapRule(config) {
  const c = config.rail;
  return {
    id: 'rail.bunching_gap',
    openAfter: c.headwayOpenCycles,
    resolveAfter: 4,
    requires: ['railFeedFresh'],
    evaluate({ now, data }) {
      if (!isServiceHours(now)) return [];
      const headway = data?.rail?.headway;
      if (!headway?.tracks || !headway.trains) return [];

      const findings = [];
      for (const track of headway.tracks) {
        if (track.count < c.headwayMinTrains || !(track.spacing > 0)) continue;
        const trains = headway.trains.filter(t =>
          t.lineCode === track.lineCode && t.directionNum === track.directionNum);
        const { bunch, gap } = trackSpacing(trains, track.spacing);
        const bunched = bunch && bunch.ratio < c.bunchRatio;
        const gapped = gap && gap.ratio > c.gapRatio;
        if (!bunched && !gapped) continue;

        const what = bunched && gapped ? 'bunched trains and a service gap' : bunched ? 'bunched trains' : 'gap in service';
        const details = {
          direction: track.directionNum,
          trainCount: track.count,
          idealSpacingCircuits: Math.round(track.spacing),
        };
        if (bunched) details.bunching = describePair(bunch);
        if (gapped) details.gap = describePair(gap);

        findings.push({
          dedupeKey: `rail.bunching_gap:line:${track.lineCode}:${track.directionNum}`,
          type: 'rail.bunching_gap',
          mode: 'rail',
          scope: { kind: 'line', id: track.lineCode },
          severity: gapped && gap.ratio > c.gapCritRatio ? 'warning' : 'info',
          title: `${lineName(track.lineCode)} (direction ${track.directionNum}): ${what}`,
          message: [bunched && `Bunching: ${describePair(bunch)}.`, gapped && `Gap: ${describePair(gap)}.`]
            .filter(Boolean).join(' '),
          details,
        });
      }
      return findings;
    },
  };
}

module.exports = { createBunchingGapRule, trackSpacing };
