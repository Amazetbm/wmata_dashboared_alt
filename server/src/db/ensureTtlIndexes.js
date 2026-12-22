'use strict';
const mongoose = require('mongoose');

async function ensureOneTtl(db, collectionName, targetSeconds, field = 'snapshotAt') {
  const coll = db.collection(collectionName);
  const keyPattern = { [field]: 1 };
  let indexes;
  try {
    indexes = await coll.listIndexes().toArray();
  } catch (err) {
    if (err.code === 26) {  // NamespaceNotFound — collection doesn't exist yet
      await coll.createIndex(keyPattern, { expireAfterSeconds: targetSeconds });
      console.log(`[ttl] ${collectionName}: created TTL index on ${field} (new collection)`);
      return;
    }
    throw err;
  }

  const idx = indexes.find(i => i.key?.[field] === 1 && Object.keys(i.key).length === 1);

  if (!idx) {
    await coll.createIndex(keyPattern, { expireAfterSeconds: targetSeconds });
    console.log(`[ttl] ${collectionName}: created TTL index on ${field}`);
    return;
  }

  const current = idx.expireAfterSeconds;
  if (current === targetSeconds) {
    console.log(`[ttl] ${collectionName}: TTL index unchanged (${targetSeconds}s)`);
    return;
  }

  await db.command({
    collMod: collectionName,
    index: { keyPattern, expireAfterSeconds: targetSeconds },
  });

  if (current === undefined || current === -1) {
    console.log(`[ttl] ${collectionName}: converted plain index → TTL (${targetSeconds}s)`);
  } else {
    console.log(`[ttl] ${collectionName}: updated TTL ${current}s → ${targetSeconds}s`);
  }
}

async function ensureTtlIndexes() {
  const days = parseInt(process.env.SNAPSHOT_RETENTION_DAYS ?? '90', 10);
  const seconds = days * 86400;
  const alertDays = parseInt(process.env.ALERT_RETENTION_DAYS ?? '90', 10);
  const db = mongoose.connection.db;

  const targets = [
    'incidents',
    'trainpositions',
    'adherencesnapshots',
    'scheduleadherencesnapshots',
    'busscheduleadherencesnapshots',
    'elevatoroutages',
    'railoccupancies',
  ].map(name => [name, seconds, 'snapshotAt']);

  // Resolved alerts expire; open alerts have resolvedAt=null and never match a TTL.
  targets.push(['alerts', alertDays * 86400, 'resolvedAt']);

  // GTFS static load attempt log (lastAttempt / lastSuccess, schedule_load_failed)
  const attemptDays = parseInt(process.env.GTFS_LOAD_ATTEMPT_RETENTION_DAYS ?? '90', 10);
  targets.push(['gtfsloadattempts', attemptDays * 86400, 'startedAt']);

  await Promise.all(
    targets.map(([name, secs, field]) =>
      ensureOneTtl(db, name, secs, field).catch(err =>
        console.error(`[ttl] ${name}: error — ${err.message}`)
      )
    )
  );
}

module.exports = { ensureTtlIndexes };
