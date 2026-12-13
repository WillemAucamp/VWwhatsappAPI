'use strict';

/**
 * Critical: outbound desk transcript append must not hang forever under
 * `_withSessionLock`.
 *
 * Trigger: Graph send succeeds (application link delivered), then
 * messageStore.append TCP-hangs (Supabase pooler / network blackhole).
 * loggingSend awaits that append while FSM holds the per-WA lock, so desk
 * Release/takeOver and further inbound queue forever. Terminal pendingLead
 * is only written after sendMessage returns — a restart mid-hang drops the
 * qualification lead even though the customer already has the form link.
 *
 * Distinct from Graph fetch hang (PR113) and inbound downloadMedia hang
 * (outside the session lock; Release still works).
 *
 * Run: node tests/transcript-append-timeout-session-lock.test.js
 */

const assert = require('assert');
const { MemorySessionStore } = require('../src/session/store');
const { createApp } = require('../src/app');
const { FsmEngine } = require('../src/engine/fsmEngine');
const config = require('../src/config');
const { driveToFinalConsent } = require('./melrose-path');

class CapturingLogger {
  constructor() {
    this.leads = [];
  }

  async logLead(record) {
    this.leads.push(record);
    return record;
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function testAppendTimeoutReleasesSessionLockAndPersistsPendingLead() {
  const store = new MemorySessionStore();
  const logger = new CapturingLogger();
  const hang = deferred();
  let appendStarted;
  const started = new Promise((r) => {
    appendStarted = r;
  });
  let appendCalls = 0;

  const messageStore = {
    async append() {
      appendCalls += 1;
      appendStarted();
      await hang.promise;
      return { id: 'late' };
    },
  };

  const snap = config.agent.transcriptAppendTimeoutMs;
  config.agent.transcriptAppendTimeoutMs = 40;

  const app = createApp({
    sessionStore: store,
    leadLogger: logger,
    messageStore,
    sendMessage: async () => ({ messages: [{ id: 'wamid-ok' }] }),
    notifyAgent: async () => ({ delivered: true }),
    engineOptions: { stubMarker: true },
    transcriptAppendTimeoutMs: 40,
  });
  const engine = app.locals.engine;

  const wa = '27828880001';
  try {
    await driveToFinalConsent(engine, wa);

    const inboundP = engine.handleInbound(wa, 'Yes, send it');
    await started;
    await new Promise((r) => setTimeout(r, 10));

    let releaseDone = false;
    const releaseP = engine.releaseToBot(wa).then((result) => {
      releaseDone = true;
      return result;
    });

    // Before timeout: Release must still be queued behind the hung append.
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(
      releaseDone,
      false,
      'Release should wait while append is in flight'
    );

    await inboundP;
    await releaseP;

    assert.strictEqual(releaseDone, true, 'Release must complete after append timeout');
    assert.ok(appendCalls >= 1, 'append must have been attempted');

    const session = await store.get(wa);
    // loggingSend timed out, returned Graph OK; _finalizeTerminal then
    // persisted soft_closed + pendingLead (CRM flush may clear it).
    assert.ok(
      session.status === 'soft_closed' || session.status === 'active',
      `expected terminal or resumed status, got ${session.status}`
    );
    assert.ok(
      logger.leads.length >= 1 || session.pendingLead,
      'qualification lead must be logged or still queued after append timeout'
    );
    assert.strictEqual(
      logger.leads[0] && logger.leads[0].exitReason,
      'qualified_self_serve'
    );

    // eslint-disable-next-line no-console
    console.log(
      '✓ transcript append timeout releases session lock; pendingLead still durable'
    );
  } finally {
    config.agent.transcriptAppendTimeoutMs = snap;
    hang.resolve();
  }
}

async function testPendingLeadPersistsBeforeDeskLabelHang() {
  const store = new MemorySessionStore();
  const logger = new CapturingLogger();
  const hang = deferred();
  let labelStarted;
  const started = new Promise((r) => {
    labelStarted = r;
  });

  const labelStore = {
    async addChatLabelByName() {
      labelStarted();
      await hang.promise;
      return { ok: true };
    },
  };

  const engine = new FsmEngine({
    sessionStore: store,
    leadLogger: logger,
    sendMessage: async () => ({ messages: [{ id: 'wamid-ok' }] }),
    notifyAgent: async () => ({ delivered: true }),
    labelStore,
    options: { stubMarker: true },
  });

  const wa = '27828880002';
  await driveToFinalConsent(engine, wa);

  const inboundP = engine.handleInbound(wa, 'Yes, send it');
  await started;

  // While desk label IO is hung, pendingLead must already be on disk.
  await new Promise((r) => setTimeout(r, 20));
  const mid = await store.get(wa);
  assert.strictEqual(mid.status, 'soft_closed');
  assert.ok(mid.pendingLead, 'pendingLead must be durable before label IO returns');
  assert.strictEqual(mid.pendingLead.exitReason, 'qualified_self_serve');

  let releaseDone = false;
  const releaseP = engine.releaseToBot(wa).then(() => {
    releaseDone = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(
    releaseDone,
    false,
    'Release still waits on label hang (lock held) — lead is already safe'
  );

  hang.resolve();
  await inboundP;
  await releaseP;
  assert.strictEqual(releaseDone, true);

  // eslint-disable-next-line no-console
  console.log('✓ pendingLead persists before desk label hang under session lock');
}

async function main() {
  // eslint-disable-next-line no-console
  console.log('Running transcript-append timeout / pendingLead ordering tests…\n');
  await testAppendTimeoutReleasesSessionLockAndPersistsPendingLead();
  await testPendingLeadPersistsBeforeDeskLabelHang();
  // eslint-disable-next-line no-console
  console.log('\nAll transcript-append timeout regression tests passed.');
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
