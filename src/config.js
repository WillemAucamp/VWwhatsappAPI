'use strict';

require('dotenv').config();

function parseList(value, fallback) {
  const raw = value == null || value === '' ? fallback : value;
  return String(raw)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function intEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

const config = {
  port: intEnv('PORT', 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  // Prefer explicit PUBLIC_BASE_URL; on Render, RENDER_EXTERNAL_URL is injected.
  publicBaseUrl: (
    process.env.PUBLIC_BASE_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    ''
  ).replace(/\/$/, ''),

  whatsapp: {
    token: process.env.WHATSAPP_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    wabaId: process.env.WHATSAPP_WABA_ID || '1777270766733626',
    // Meta Commerce catalog linked to this WABA (VW Melrose stock).
    catalogId:
      process.env.WHATSAPP_CATALOG_ID || '1067415159340072',
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || 'change-me-verify-token',
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v21.0',
    graphBaseUrl: process.env.WHATSAPP_GRAPH_BASE_URL || 'https://graph.facebook.com',
  },

  agent: {
    handoverNumber: process.env.AGENT_HANDOVER_NUMBER || '',
    notifyWebhookUrl: process.env.AGENT_NOTIFY_WEBHOOK_URL || '',
    deskEnabled:
      String(process.env.AGENT_DESK_ENABLED || 'true').toLowerCase() !== 'false',
    deskPassword: process.env.AGENT_DESK_PASSWORD || '',
    transcriptPath: process.env.AGENT_TRANSCRIPT_PATH || './data/transcripts',
    mediaPath: process.env.AGENT_MEDIA_PATH || './data/media',
    shortcutsPath:
      process.env.AGENT_SHORTCUTS_PATH || './data/agent/shortcuts.json',
    labelsPath: process.env.AGENT_LABELS_PATH || './data/agent/labels.json',
    chatReadsPath:
      process.env.AGENT_CHAT_READS_PATH || './data/agent/chat_reads.json',
    // file | postgres — defaults to postgres when DATABASE_URL is set (Supabase).
    messageStore: (process.env.MESSAGE_STORE || '').toLowerCase(),
    databaseUrl: process.env.DATABASE_URL || '',
    // Skip unread/label/session enrichment on the inbox list (Render emergency).
    deskEmergency:
      String(process.env.AGENT_DESK_EMERGENCY || '').toLowerCase() === 'true',
    inboxEnrichMs: intEnv('AGENT_DESK_INBOX_ENRICH_MS', 1500),
    inboxListMs: intEnv('AGENT_DESK_INBOX_LIST_MS', 8000),
    // Off-request-thread funnel label backfill. Never runs on GET /api/chats.
    labelBackfillEnabled:
      String(process.env.AGENT_DESK_LABEL_BACKFILL || 'true').toLowerCase() !==
      'false',
    labelBackfillIntervalMs: intEnv('AGENT_DESK_LABEL_BACKFILL_MS', 20000),
    labelBackfillBatch: intEnv('AGENT_DESK_LABEL_BACKFILL_BATCH', 2),
    labelBackfillTickMs: intEnv('AGENT_DESK_LABEL_BACKFILL_TICK_MS', 1500),
    // Send the customer a WhatsApp read receipt (blue ticks) when staff open a
    // chat on the desk. Customer-visible, so opt in explicitly.
    sendReadReceipts:
      String(process.env.AGENT_DESK_SEND_READ_RECEIPTS || '').toLowerCase() ===
      'true',
    // loggingSend awaits transcript append after Graph OK while FSM/follow-up
    // hold `_withSessionLock`. An unbounded Postgres hang would brick that WA
    // (Release/takeOver/inbound queue forever) and delay pendingLead persist.
    transcriptAppendTimeoutMs: intEnv('TRANSCRIPT_APPEND_TIMEOUT_MS', 15_000),
  },


  session: {
    ttlMs: intEnv('SESSION_TTL_MS', 24 * 60 * 60 * 1000),
    store: (process.env.SESSION_STORE || 'file').toLowerCase(),
    storePath: process.env.SESSION_STORE_PATH || './data/sessions',
    redisUrl: process.env.REDIS_URL || '',
  },

  fsm: {
    maxInvalidAttempts: intEnv('MAX_INVALID_ATTEMPTS', 1),
    helpIntentKeywords: parseList(
      process.env.HELP_INTENT_KEYWORDS,
      'help,agent,human,stop,opt out,optout'
    ),
    reopenKeywords: parseList(
      process.env.REOPEN_KEYWORDS,
      'restart,start,hello,hi'
    ),
  },

  links: {
    applicationLink:
      process.env.APPLICATION_LINK ||
      'https://forms.gle/eZq13HF91GpGqivU9',
    stockLink: process.env.STOCK_LINK || '',
  },

  /**
   * No-reply follow-ups while waiting on an active (non-terminal) question.
   * First nudge after `firstDelayMs`, then every `intervalMs`, up to `maxCount`.
   */
  followUp: {
    enabled: String(process.env.FOLLOW_UP_ENABLED || 'true').toLowerCase() !== 'false',
    firstDelayMs: intEnv('FOLLOW_UP_FIRST_MS', 30 * 60 * 1000),
    intervalMs: intEnv('FOLLOW_UP_INTERVAL_MS', 4 * 60 * 60 * 1000),
    maxCount: intEnv('FOLLOW_UP_MAX', 3),
    pollMs: intEnv('FOLLOW_UP_POLL_MS', 60 * 1000),
    includePrompt:
      String(process.env.FOLLOW_UP_INCLUDE_PROMPT || 'true').toLowerCase() !== 'false',
    notifyAgentOnExhausted:
      String(process.env.FOLLOW_UP_NOTIFY_ON_EXHAUSTED || 'false').toLowerCase() ===
      'true',
  },

  logger: {
    type: (process.env.LEAD_LOGGER || 'console').toLowerCase(),
    path: process.env.LEAD_LOG_PATH || './data/logs/leads.jsonl',
  },
};

module.exports = config;
