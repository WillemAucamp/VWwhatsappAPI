'use strict';

/**
 * Critical: outbound Graph fetch must not hang forever under `_withSessionLock`.
 *
 * Trigger: FSM send (or follow-up) awaits Meta; the socket never completes.
 * Without a fetch deadline the per-WA lock never releases — inbound and desk
 * Release/takeOver queue forever (permanent silent hold, no working Release).
 *
 * Run: node tests/graph-timeout-session-lock.test.js
 */

const assert = require('assert');
const { MemorySessionStore } = require('../src/session/store');
const { FsmEngine } = require('../src/engine/fsmEngine');
const {
  cloudApiSendMessage,
  resetSendMessage,
} = require('../src/transport/whatsapp');
const config = require('../src/config');

class CapturingLogger {
  async logLead(record) {
    return record;
  }
}

/** Stall like a wedged Meta socket, but honour AbortSignal like undici/fetch. */
function hangingFetch(_url, options = {}) {
  return new Promise((_resolve, reject) => {
    const signal = options.signal;
    if (!signal) return;
    if (signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      },
      { once: true }
    );
  });
}

async function testGraphFetchTimesOut() {
  const snap = {
    token: config.whatsapp.token,
    phoneNumberId: config.whatsapp.phoneNumberId,
    graphTimeoutMs: config.whatsapp.graphTimeoutMs,
  };
  config.whatsapp.token = 'test-token';
  config.whatsapp.phoneNumberId = '123456';
  config.whatsapp.graphTimeoutMs = 50;
  const originalFetch = global.fetch;
  global.fetch = hangingFetch;

  try {
    let err;
    try {
      await cloudApiSendMessage('27821234567', { text: 'hello' });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'send must reject when Graph never responds');
    assert.strictEqual(err.code, 'WHATSAPP_GRAPH_TIMEOUT');
    assert.ok(
      /timed out/i.test(err.message),
      `expected timeout message, got: ${err.message}`
    );
    // eslint-disable-next-line no-console
    console.log('✓ stalled Graph fetch rejects with WHATSAPP_GRAPH_TIMEOUT');
  } finally {
    global.fetch = originalFetch;
    Object.assign(config.whatsapp, snap);
    resetSendMessage();
  }
}

async function testHungSendReleasesSessionLockForTakeOver() {
  const store = new MemorySessionStore();
  const logger = new CapturingLogger();
  let blockSend = false;
  const releaseSend = (() => {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  })();
  let sendStarted;
  const started = new Promise((r) => {
    sendStarted = r;
  });

  const engine = new FsmEngine({
    sessionStore: store,
    leadLogger: logger,
    sendMessage: async () => {
      if (!blockSend) return { ok: true };
      sendStarted();
      await releaseSend.promise;
      const err = new Error('WhatsApp Graph request timed out after 50ms');
      err.code = 'WHATSAPP_GRAPH_TIMEOUT';
      err.status = 504;
      throw err;
    },
    notifyAgent: async () => ({ delivered: false, reason: 'test' }),
    options: { stubMarker: true },
  });

  const wa = '27829991111';
  // Establish an active choice state, then hang the next outbound under the lock.
  await engine.handleInbound(wa, 'hi');
  blockSend = true;
  const hung = engine.handleInbound(wa, 'qualify me');
  await started;

  // While the hung send holds the lock, takeOver must queue — and must finish
  // once the send times out / rejects (lock released in `finally`).
  const takeoverPromise = engine.takeOver(wa, { silent: true });
  await new Promise((r) => setImmediate(r));

  releaseSend.resolve();
  await assert.rejects(hung, (err) => err && err.code === 'WHATSAPP_GRAPH_TIMEOUT');
  const takeover = await takeoverPromise;
  assert.strictEqual(takeover.session.agentTakenOver, true);

  const session = await store.get(wa);
  assert.strictEqual(session.agentTakenOver, true);
  assert.strictEqual(session.status, 'quiet');

  // Release path must also be able to acquire the lock after the hang.
  blockSend = false;
  await engine.releaseToBot(wa);
  const after = await store.get(wa);
  assert.strictEqual(after.agentTakenOver, false);

  // eslint-disable-next-line no-console
  console.log(
    '✓ Graph send failure releases session lock so takeOver/Release can run'
  );
}

async function main() {
  await testGraphFetchTimesOut();
  await testHungSendReleasesSessionLockForTakeOver();
  // eslint-disable-next-line no-console
  console.log('\ngraph-timeout-session-lock tests passed.');
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
