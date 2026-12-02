'use strict';
const axios = require('axios');
const { severityRank } = require('./config');

const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 1000;
const HTTP_TIMEOUT_MS = 5000;

const EVENT_LABEL = { open: 'OPENED', escalate: 'ESCALATED', resolve: 'RESOLVED' };
const SEVERITY_ICON = { info: ':information_source:', warning: ':warning:', critical: ':rotating_light:' };

function slackEscape(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function scopeLabel(alert) {
  return `${alert.scope?.kind ?? '?'}:${alert.scope?.id ?? '?'}`;
}

function iconFor(event, alert) {
  return event === 'resolve' ? ':white_check_mark:' : (SEVERITY_ICON[alert.severity] ?? '');
}

function buildSlackPayload(event, alert, dashboardUrl) {
  const head = `${iconFor(event, alert)} *${EVENT_LABEL[event] ?? event}* [${alert.severity}] ${slackEscape(alert.title)}`;
  const lines = [
    head,
    `*Severity:* ${alert.severity} · *Mode:* ${alert.mode} · *Scope:* ${slackEscape(scopeLabel(alert))}`,
  ];
  if (alert.message) lines.push(slackEscape(alert.message));
  if (dashboardUrl) lines.push(`<${dashboardUrl}|Open dashboard>`);
  return {
    text: `${EVENT_LABEL[event] ?? event}: [${alert.severity}] ${alert.title}`,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }],
  };
}

function buildSlackDigest(batchKey, items, dashboardUrl) {
  const lines = [`*Alert digest* (${items.length}) — ${slackEscape(batchKey)}`];
  for (const { event, alert } of items) {
    lines.push(`• ${iconFor(event, alert)} ${EVENT_LABEL[event] ?? event} [${alert.severity}] ${slackEscape(alert.title)} (${slackEscape(scopeLabel(alert))})`);
  }
  if (dashboardUrl) lines.push(`<${dashboardUrl}|Open dashboard>`);
  return {
    text: `Alert digest: ${items.length} update(s)`,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }],
  };
}

/**
 * Alert notifier: Slack incoming webhook + generic JSON webhook.
 * Fire-and-forget — callers never await delivery, and failures are logged once per alert/channel.
 *
 * @param {{ config, http?: Function, setTimeoutFn?: Function, clearTimeoutFn?: Function, random?: Function, logger?: Console }} deps
 */
function createNotifier({
  config,
  http = (url, body) => axios.post(url, body, { timeout: HTTP_TIMEOUT_MS }),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  random = Math.random,
  logger = console,
}) {
  const loggedFailures = new Set();
  /** batchKey → { items: [{event, alert}], timer } */
  const batches = new Map();

  const sleep = ms => new Promise(resolve => setTimeoutFn(resolve, ms));

  function channels() {
    const list = [];
    if (config.slackWebhookUrl) list.push({ name: 'slack', url: config.slackWebhookUrl });
    if (config.webhookUrl)      list.push({ name: 'webhook', url: config.webhookUrl });
    return list;
  }

  function shouldSend(event, alert) {
    const sev = event === 'resolve' ? (alert.peakSeverity ?? alert.severity) : alert.severity;
    return severityRank(sev) >= severityRank(config.notifyMinSeverity);
  }

  async function deliver(channel, payload, alertIds) {
    let lastErr;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await http(channel.url, payload);
        return true;
      } catch (err) {
        lastErr = err;
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(BASE_DELAY_MS * 2 ** attempt + Math.floor(random() * 250));
        }
      }
    }
    for (const id of alertIds) {
      const key = `${channel.name}:${id}`;
      if (loggedFailures.has(key)) continue;
      loggedFailures.add(key);
      logger.error(`[alerts] ${channel.name} delivery failed for alert ${id} after ${MAX_ATTEMPTS} attempts: ${lastErr?.message}`);
    }
    return false;
  }

  function sendSingle(event, alert) {
    const id = String(alert._id ?? alert.dedupeKey);
    return Promise.all(channels().map(ch => deliver(
      ch,
      ch.name === 'slack' ? buildSlackPayload(event, alert, config.dashboardUrl) : { event, alert },
      [id],
    )));
  }

  function sendDigest(batchKey, items) {
    if (items.length === 1) return sendSingle(items[0].event, items[0].alert);
    const ids = items.map(i => String(i.alert._id ?? i.alert.dedupeKey));
    return Promise.all(channels().map(ch => deliver(
      ch,
      ch.name === 'slack'
        ? buildSlackDigest(batchKey, items, config.dashboardUrl)
        : { event: 'digest', batchKey, items },
      ids,
    )));
  }

  function flushBatch(batchKey) {
    const batch = batches.get(batchKey);
    if (!batch) return Promise.resolve();
    batches.delete(batchKey);
    if (batch.timer) clearTimeoutFn(batch.timer);
    return sendDigest(batchKey, batch.items);
  }

  return {
    /**
     * @param {'open'|'escalate'|'resolve'} event
     * @param {object} alert - lean Alert document
     * @param {{ batchKey?: string }} [rule]
     * @returns {Promise<void>} resolves when delivery (or queuing) finishes; never rejects
     */
    notify(event, alert, rule) {
      if (!channels().length || !shouldSend(event, alert)) return Promise.resolve();

      if (rule?.batchKey && config.batchWindowSec > 0) {
        let batch = batches.get(rule.batchKey);
        if (!batch) {
          batch = { items: [], timer: null };
          batches.set(rule.batchKey, batch);
          batch.timer = setTimeoutFn(() => { flushBatch(rule.batchKey); }, config.batchWindowSec * 1000);
        }
        batch.items.push({ event, alert });
        return Promise.resolve();
      }

      return sendSingle(event, alert).then(() => undefined);
    },

    /** Send all pending digests now. */
    flush() {
      return Promise.all([...batches.keys()].map(flushBatch)).then(() => undefined);
    },
  };
}

module.exports = { createNotifier, buildSlackPayload, buildSlackDigest };
