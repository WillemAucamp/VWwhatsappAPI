'use strict';

/**
 * Regression: FileSessionStore TTL purge must not wipe a session that an
 * inbound restart rewrote after a stale expired snapshot was read.
 *
 * Follow-up scheduler, label backfill, and desk enrichment call listAll while
 * webhooks may restart the same WA. Awaiting delete() per expired file yielded
 * to the event loop so the stale unlink ran after the fresh set().
 *
 * Run: node tests/session-listall-ttl-race.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  FileSessionStore,
  createEmptySession,
  isSessionExpired,
} = require('../src/session/store');

async function testDeleteSyncIfExpiredReChecksDisk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listall-ttl-race-'));
  const store = new FileSessionStore(dir);
  const wa = '27821110001';

  try {
    const expired = createEmptySession(wa);
    expired.status = 'soft_closed';
    expired.currentState = 'SEND_LINK';
    expired.path = ['GREETING', 'SEND_LINK'];
    await store.set(wa, expired);

    const file = store._file(wa);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    disk.updatedAt = Date.now() - 48 * 60 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify(disk, null, 2));
    assert.strictEqual(isSessionExpired(disk), true);

    // Inbound post-TTL restart rewrites the same WA with a live funnel state
    const neu = createEmptySession(wa);
    neu.currentState = 'EMPLOYED_INCOME_CHECK';
    neu.status = 'active';
    neu.path = ['GREETING', 'EMPLOYED_INCOME_CHECK'];
    await store.set(wa, neu);

    // Stale listAll snapshot still thinks the WA is expired; purge must re-read
    assert.strictEqual(isSessionExpired(disk), true);
    const deleted = store._deleteSyncIfExpired(wa);
    assert.strictEqual(
      deleted,
      false,
      're-check must refuse to unlink a non-expired restart'
    );

    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(after.currentState, 'EMPLOYED_INCOME_CHECK');
    assert.strictEqual(after.status, 'active');
    assert.deepStrictEqual(after.path, [
      'GREETING',
      'EMPLOYED_INCOME_CHECK',
    ]);

    // eslint-disable-next-line no-console
    console.log(
      '✓ TTL purge re-check keeps post-expiry inbound restart session'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testListAllLoopHasNoAwaitGap() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listall-sync-'));
  const store = new FileSessionStore(dir);
  const wa = '27821110002';

  try {
    const expired = createEmptySession(wa);
    await store.set(wa, expired);
    const file = store._file(wa);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    disk.updatedAt = Date.now() - 48 * 60 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify(disk, null, 2));

    let interleaved = false;
    const pending = Promise.resolve().then(() => {
      interleaved = true;
    });

    // listAll must finish its sync purge before any microtask runs
    const listed = store.listAll();
    assert.strictEqual(interleaved, false, 'listAll must not yield mid-loop');
    await pending;
    await listed;
    assert.strictEqual(fs.existsSync(file), false, 'expired file purged');

    // eslint-disable-next-line no-console
    console.log('✓ listAll TTL purge loop does not await per file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testPreFixAwaitDeleteRaceWouldWipe() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listall-old-race-'));
  const store = new FileSessionStore(dir);
  const wa = '27821110003';

  try {
    const expired = createEmptySession(wa);
    await store.set(wa, expired);
    const file = store._file(wa);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    disk.updatedAt = Date.now() - 48 * 60 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify(disk, null, 2));

    // Old shape: await delete() after reading expired snapshot
    let resumeDelete;
    const deleteGate = new Promise((resolve) => {
      resumeDelete = resolve;
    });
    const originalDelete = store.delete.bind(store);
    store.delete = async (n) => {
      if (String(n) === wa) await deleteGate;
      return originalDelete(n);
    };

    const stale = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(isSessionExpired(stale), true);
    const staleDelete = store.delete(stale.waNumber);

    const neu = createEmptySession(wa);
    neu.currentState = 'EMPLOYED_INCOME_CHECK';
    neu.status = 'active';
    neu.path = ['GREETING', 'EMPLOYED_INCOME_CHECK'];
    await store.set(wa, neu);
    assert.ok(fs.existsSync(file));

    resumeDelete();
    await staleDelete;
    assert.strictEqual(
      fs.existsSync(file),
      false,
      'document: naive await-delete after stale read wipes the restart'
    );

    // eslint-disable-next-line no-console
    console.log('✓ documented: await-delete after stale TTL read wipes restart');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await testDeleteSyncIfExpiredReChecksDisk();
  await testListAllLoopHasNoAwaitGap();
  await testPreFixAwaitDeleteRaceWouldWipe();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
