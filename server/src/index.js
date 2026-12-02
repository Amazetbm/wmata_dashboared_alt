require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { startPolling } = require('./jobs/poller');
const { ensureTtlIndexes } = require('./db/ensureTtlIndexes');
const incidentRoutes = require('./routes/incidents');
const trainRoutes = require('./routes/trains');
const elevatorRoutes = require('./routes/elevators');
const predictionRoutes = require('./routes/predictions');
const adherenceRoutes = require('./routes/adherence');
const scheduleAdherenceRoutes = require('./routes/scheduleAdherence');
const outageRoutes    = require('./routes/outages');
const mapRoutes       = require('./routes/map');
const busRoutes       = require('./routes/bus');
const assistantRoutes = require('./routes/assistant');
const scheduleRoutes  = require('./routes/schedule');
const statusRoutes    = require('./routes/status');
const busScheduleAdherenceRoutes = require('./routes/busScheduleAdherence');
const busAdherenceRoutes         = require('./routes/busAdherence');
const alertRoutes     = require('./routes/alerts');
const scheduleLoader  = require('./jobs/scheduleLoader');
const { initAlerts }  = require('./lib/alerts');

const app = express();
app.set('trust proxy', 1); // trust X-Real-IP from nginx for rate limiting
app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.use('/api/incidents', incidentRoutes);
app.use('/api/trains', trainRoutes);
app.use('/api/elevators', elevatorRoutes);
app.use('/api/predictions', predictionRoutes);
app.use('/api/adherence', adherenceRoutes);
app.use('/api/adherence/schedule', scheduleAdherenceRoutes);
app.use('/api/outages',  outageRoutes);
app.use('/api/map',     mapRoutes);
app.use('/api/bus',       busRoutes);
app.use('/api/bus/adherence/schedule', busScheduleAdherenceRoutes);
app.use('/api/bus/adherence', busAdherenceRoutes);
app.use('/api/assistant', assistantRoutes);
app.use('/api/schedule', scheduleRoutes);
app.use('/api/status',  statusRoutes);
app.use('/api/alerts',  alertRoutes);

mongoose.connect(process.env.MONGODB_URI)
  .then(async () => {
    console.log('MongoDB connected');
    await ensureTtlIndexes();
    await initAlerts().catch(err => console.error('[alerts] init failed:', err.message));
    startPolling();
    await scheduleLoader.init('rail');
    scheduleLoader.init('bus').catch(err => console.error('[server] Bus schedule loader failed:', err.message));
    const port = process.env.PORT || 3000;
    app.listen(port, () => console.log(`Server running on port ${port}`));
  })
  .catch(err => {
    console.error('MongoDB connection failed:', err);
    process.exit(1);
  });
