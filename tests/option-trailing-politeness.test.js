'use strict';

/**
 * Regression: affirmative free-text with trailing politeness must not
 * false-handover into quiet + agentTakenOver (silent hold until Release).
 *
 * Customers often reply "yes please" / "good thanks" / "yes, thank you" at
 * Yes/Good menus. Exact optionLabels miss → OFF_MENU_RECOVERY; a natural
 * second try (bare "yes"/"good") still misses OFF_MENU labels → HUMAN_HANDOVER
 * + quiet agentTakenOver, and FINAL_CONSENT never reaches SEND_LINK.
 *
 * Distinct from punctuated Yes! (PR85) and single-token ok/sure/yeah (PR95).
 *
 * Run: npm test
 */

const assert = require('assert');
const { MemorySessionStore } = require('../src/session/store');
const { FsmEngine, matchOption } = require('../src/engine/fsmEngine');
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
  const employed = STATES.EMPLOYED_INCOME_CHECK;
  assert.strictEqual(
    matchOption(employed, 'yes please'),
    'employed_income_yes'
  );
  assert.strictEqual(
    matchOption(employed, 'yes, thank you'),
    'employed_income_yes'
  );
  assert.strictEqual(matchOption(employed, 'yes thanks'), 'employed_income_yes');
  assert.strictEqual(
    matchOption(employed, 'yesterday'),
    null,
    'yesterday must not match yes'
  );
  assert.strictEqual(
    matchOption(employed, 'yes later'),
    null,
    'yes later must not affirm'
  );

  const credit = STATES.CREDIT_CHECK;
  assert.strictEqual(matchOption(credit, 'good thanks'), 'credit_good');
  assert.strictEqual(matchOption(credit, 'good please'), 'credit_good');

  const finalConsent = STATES.FINAL_CONSENT;
  assert.strictEqual(matchOption(finalConsent, 'yes please'), 'consent_yes');
  assert.strictEqual(
    matchOption(finalConsent, 'yes send it please'),
    'consent_yes'
  );

  // eslint-disable-next-line no-console
  console.log('✓ matchOption accepts trailing politeness, rejects false prefixes');
}

async function testYesPleaseMustNotFalseHandover() {
  const { store, logger, engine } = makeEngine();
  const wa = '27825550101';

  await engine.handleInbound(wa, 'hi');
  await engine.handleInbound(wa, 'qualify me');

  let session = await store.get(wa);
  assert.strictEqual(session.currentState, 'EMPLOYED_INCOME_CHECK');

  await engine.handleInbound(wa, 'yes please');
  session = await store.get(wa);
  assert.strictEqual(
    session.currentState,
    'LICENSE_CHECK',
    'yes please must advance employment check, not OFF_MENU_RECOVERY'
  );
  assert.strictEqual(session.agentTakenOver, false);

  await engine.handleInbound(wa, 'yes, thank you');
  session = await store.get(wa);
  assert.strictEqual(
    session.currentState,
    'CREDIT_CHECK',
    'yes, thank you must advance licence check'
  );

  await engine.handleInbound(wa, 'good thanks');
  session = await store.get(wa);
  assert.strictEqual(
    session.currentState,
    'FINAL_CONSENT',
    'good thanks must advance credit check'
  );

  await engine.handleInbound(wa, 'yes please');
  session = await store.get(wa);
  assert.strictEqual(
    session.currentState,
    'SEND_LINK',
    'yes please at FINAL_CONSENT must deliver the application link path'
  );
  assert.strictEqual(session.agentTakenOver, false);
  assert.notStrictEqual(session.lastExitReason, 'human_requested');
  assert.ok(
    !logger.leads.some((l) => l && l.exitReason === 'human_requested'),
    'must not log human_requested after polite yes path'
  );

  // eslint-disable-next-line no-console
  console.log(
    '✓ trailing politeness yes/good advances funnel to SEND_LINK without false handover'
  );
}

async function testControlBareYesStillWorks() {
  const { store, engine } = makeEngine();
  const wa = '27825550102';
  await driveToFinalConsent(engine, wa);
  await engine.handleInbound(wa, 'yes');
  const session = await store.get(wa);
  assert.strictEqual(session.currentState, 'SEND_LINK');
  assert.strictEqual(session.agentTakenOver, false);

  // eslint-disable-next-line no-console
  console.log('✓ bare yes at FINAL_CONSENT still reaches SEND_LINK');
}

async function main() {
  await testMatchOptionUnit();
  await testYesPleaseMustNotFalseHandover();
  await testControlBareYesStillWorks();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
