'use strict';
const router = require('express').Router();
const mongoose = require('mongoose');
const Alert = require('../models/Alert');
const { getAlerts, getAlertSummary, MODES } = require('../assistant/toolHandlers/getAlerts');
const { SEVERITIES } = require('../lib/alerts/config');
const { getEngineStatus } = require('../lib/alerts');

const ALERTS_ENABLED = process.env.ALERTS_ENABLED === 'true';
const MAX_LIMIT = 200;

router.use((_req, res, next) => {
  if (!ALERTS_ENABLED) return res.status(503).json({ error: 'Alerts are disabled (ALERTS_ENABLED)' });
  next();
});

// Open-alert counts by mode and severity — declared before /:id
router.get('/summary', async (_req, res) => {
  try {
    res.json({ ...(await getAlertSummary(new Date())), engine: getEngineStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/', async (req, res) => {
  const { status, mode, severity, from, to } = req.query;

  if (status && !['open', 'resolved'].includes(status))
    return res.status(400).json({ error: 'status must be open or resolved' });
  if (mode && !MODES.includes(mode))
    return res.status(400).json({ error: `mode must be one of ${MODES.join(', ')}` });
  if (severity && !SEVERITIES.includes(severity))
    return res.status(400).json({ error: `severity must be one of ${SEVERITIES.join(', ')}` });

  const fromDate = from ? new Date(from) : null;
  const toDate   = to   ? new Date(to)   : null;
  if ((fromDate && isNaN(fromDate)) || (toDate && isNaN(toDate)))
    return res.status(400).json({ error: 'from and to must be valid ISO 8601 dates' });
  if (fromDate && toDate && fromDate >= toDate)
    return res.status(400).json({ error: 'from must be before to' });

  const page  = req.query.page  === undefined ? 1  : Number(req.query.page);
  const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  if (!Number.isInteger(page) || page < 1)
    return res.status(400).json({ error: 'page must be a positive integer' });
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    return res.status(400).json({ error: `limit must be an integer between 1 and ${MAX_LIMIT}` });

  try {
    const list = await getAlerts({
      status, mode, severity,
      from: fromDate ?? undefined,
      to:   toDate   ?? undefined,
      page, limit,
    });
    // engine: which rules can't run right now — so "no alerts" can't hide "alerts can't run"
    res.json({ ...list, engine: getEngineStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id))
    return res.status(400).json({ error: 'invalid alert id' });
  try {
    const alert = await Alert.findById(req.params.id).lean();
    if (!alert) return res.status(404).json({ error: 'alert not found' });
    res.json(alert);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
