'use strict';

/**
 * Regression: FINAL_CONSENT prompt-echo free-text must not false-handover.
 *
 * Copy asks "Ready for me to send it?". Customers often reply "ready" /
 * "I'm ready" / "not ready" / "go ahead" / "please send it". Exact optionLabels
 * missed those → OFF_MENU_RECOVERY; a natural second try (bare "yes"/"no")
 * still misses OFF_MENU labels → HUMAN_HANDOVER + quiet agentTakenOver, and
 * SEND_LINK never runs.
 *
 * Distinct from punctuated Yes! (PR85), ok/sure/yeah (PR95), and trailing
 * politeness yes please (PR121 — label must be a prefix; "ready" / leading
 * "please send it" still miss).
 *
 * Run: node tests/final-consent-ready.test.js
 */

const assert = require('assert');
const { MemorySessionStore } = require('../src/session/store');
const { FsmEngine, matchOption, normalizeInput } = require('../src/engine/fsmEngine');
const { STATES } = require('../src/fsm/states');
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

function makeEngine() {
  const store = new MemorySessionStore();
  const logger = new CapturingLogger();
  const engine = new FsmEngine({
    sessionStore: store,
    leadLogger: logger,
    sendMessage: async () => ({ ok: true }),
    notifyAgent: async () => ({ delivered: true }),
    options: { stubMarker: true },
  });
  return { store, logger, engine };
}

async function testMatchOptionUnit() {
  const finalConsent = STATES.FINAL_CONSENT;
  assert.strictEqual(matchOption(finalConsent, normalizeInput('ready')), 'consent_yes');
  assert.strictEqual(
    matchOption(finalConsent, normalizeInput("I'm ready")),
    'consent_yes'
  );
  assert.strictEqual(
    matchOption(finalConsent, normalizeInput('i am ready')),
    'consent_yes'
  );
  assert.strictEqual(
    matchOption(finalConsent, normalizeInput('go ahead')),
    'consent_yes'
  );
  assert.strictEqual(
    matchOption(finalConsent, normalizeInput('please send it')),
    'consent_yes'
  );
  assert.strictEqual(matchOption(finalConsent, normalizeInput('yebo')), 'consent_yes');
  assert.strictEqual(
    matchOption(finalConsent, normalizeInput('not ready')),
    'consent_no'
  );
  assert.strictEqual(
    matchOption(finalConsent, normalizeInput("I'm not ready")),
    'consent_no'
  );
  assert.strictEqual(
    matchOption(finalConsent, normalizeInput('ready later')),
    null,
    'ready later must not affirm'
  );
  // eslint-disable-next-line no-console
  console.log('✓ FINAL_CONSENT matchOption accepts ready / not ready prompt echoes');
}

async function assertSendLink(engine, store, logger, wa, text) {
  await driveToFinalConsent(engine, wa);
  let session = await store.get(wa);
  assert.strictEqual(session.currentState, 'FINAL_CONSENT');

  await engine.handleInbound(wa, text);
  session = await store.get(wa);
  assert.strictEqual(
    session.currentState,
    'SEND_LINK',
    `${JSON.stringify(text)} must reach SEND_LINK, not OFF_MENU/HUMAN`
  );
  assert.strictEqual(session.status, 'soft_closed');
  assert.strictEqual(session.agentTakenOver, false);
  assert.strictEqual(session.lastExitReason, 'qualified_self_serve');
  assert.ok(
    logger.leads.some((l) => l.exitReason === 'qualified_self_serve'),
    'qualification lead must be logged'
  );
}

async function testReadyReachesSendLink() {
  const { store, logger, engine } = makeEngine();
  await assertSendLink(engine, store, logger, '27825550201', 'ready');
  // eslint-disable-next-line no-console
  console.log('✓ free-text "ready" at FINAL_CONSENT reaches SEND_LINK');
}

async function testImReadyReachesSendLink() {
  const { store, logger, engine } = makeEngine();
  await assertSendLink(engine, store, logger, '27825550202', "I'm ready");
  // eslint-disable-next-line no-console
  console.log('✓ free-text "I\'m ready" at FINAL_CONSENT reaches SEND_LINK');
}

async function testGoAheadAndPleaseSendIt() {
  const a = makeEngine();
  await assertSendLink(a.engine, a.store, a.logger, '27825550203', 'go ahead');
  const b = makeEngine();
  await assertSendLink(b.engine, b.store, b.logger, '27825550204', 'please send it');
  // eslint-disable-next-line no-console
  console.log('✓ "go ahead" / "please send it" reach SEND_LINK');
}

async function testNotReadyDeclinesWithoutFalseHuman() {
  const { store, logger, engine } = makeEngine();
  const wa = '27825550205';
  await driveToFinalConsent(engine, wa);

  await engine.handleInbound(wa, 'not ready');
  const session = await store.get(wa);
  assert.strictEqual(
    session.currentState,
    'CONSENT_NO_HANDOVER',
    '"not ready" must take the consent_no path, not OFF_MENU → human_requested'
  );
  assert.strictEqual(session.status, 'quiet');
  assert.strictEqual(session.agentTakenOver, true);
  assert.strictEqual(session.lastExitReason, 'declined_self_serve');
  assert.ok(
    !logger.leads.some((l) => l.exitReason === 'human_requested'),
    'must not invent human_requested after prompt-echo decline'
  );
  // eslint-disable-next-line no-console
  console.log('✓ free-text "not ready" declines without false HUMAN_HANDOVER');
}

async function testControlYesStillWorks() {
  const { store, logger, engine } = makeEngine();
  await assertSendLink(engine, store, logger, '27825550206', 'yes');
  // eslint-disable-next-line no-console
  console.log('✓ control bare "yes" still reaches SEND_LINK');
}

async function main() {
  await testMatchOptionUnit();
  await testReadyReachesSendLink();
  await testImReadyReachesSendLink();
  await testGoAheadAndPleaseSendIt();
  await testNotReadyDeclinesWithoutFalseHuman();
  await testControlYesStillWorks();
  // eslint-disable-next-line no-console
  console.log('\nfinal-consent-ready tests passed.');
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
