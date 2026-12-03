'use strict';

/**
 * Regression: idle Postgres pool clients must not crash the process.
 *
 * Supabase/Render can terminate idle pooled connections (pooler restart,
 * failover, NAT reset). pg-pool emits that as pool 'error'. Without a
 * listener Node throws Unhandled 'error' event and exits — after webhook
 * early 200, in-flight inbound work is permanently lost.
 */

const assert = require('assert');
const net = require('net');
const { spawnSync } = require('child_process');
const path = require('path');

function writeMsg(socket, type, body) {
  const len = Buffer.alloc(4);
  len.writeInt32BE(body.length + 4, 0);
  socket.write(Buffer.concat([Buffer.from(type), len, body]));
}

function readyForQuery(socket) {
  writeMsg(socket, 'Z', Buffer.from([0x49])); // Idle
}

function authOk(socket) {
  const body = Buffer.alloc(4);
  body.writeInt32BE(0, 0);
  writeMsg(socket, 'R', body);
  writeMsg(socket, 'K', Buffer.alloc(8));
  readyForQuery(socket);
}

function respondSimpleQuery(socket) {
  const name = Buffer.from('ok\0');
  const rest = Buffer.alloc(18);
  rest.writeInt32BE(0, 0);
  rest.writeInt16BE(0, 4);
  rest.writeInt32BE(25, 6);
  rest.writeInt16BE(-1, 10);
  rest.writeInt32BE(-1, 12);
  rest.writeInt16BE(0, 16);
  writeMsg(socket, 'T', Buffer.concat([Buffer.from([0x00, 0x01]), name, rest]));
  const val = Buffer.from('1');
  const l = Buffer.alloc(4);
  l.writeInt32BE(val.length, 0);
  writeMsg(socket, 'D', Buffer.concat([Buffer.from([0x00, 0x01]), l, val]));
  writeMsg(socket, 'C', Buffer.from('SELECT 1\0'));
  readyForQuery(socket);
}

function startFakePostgres() {
  return new Promise((resolve) => {
    let clientSocket = null;
    const server = net.createServer((socket) => {
      clientSocket = socket;
      let buf = Buffer.alloc(0);
      let startupDone = false;
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!startupDone) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          buf = buf.slice(len);
          startupDone = true;
          authOk(socket);
        }
        while (buf.length >= 5) {
          const type = String.fromCharCode(buf[0]);
          const len = buf.readInt32BE(1);
          if (buf.length < 1 + len) break;
          buf = buf.slice(1 + len);
          if (type === 'Q') respondSimpleQuery(socket);
          else if (type === 'X') socket.end();
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        destroyIdle: () => {
          if (clientSocket) clientSocket.destroy();
        },
        close: () =>
          new Promise((r) => {
            server.close(() => r());
          }),
      });
    });
  });
}

async function testIdleDropDoesNotCrashAndPoolRecovers() {
  const fake = await startFakePostgres();
  const url = `postgres://u:p@localhost:${fake.port}/db`;
  const { getSharedPool } = require('../src/agent/pg');
  const pool = getSharedPool(url);

  const first = await pool.query('select 1 as ok');
  assert.strictEqual(first.rows[0].ok, '1');

  await new Promise((r) => setTimeout(r, 50));
  fake.destroyIdle();
  // Give the pool time to emit 'error' on the discarded idle client.
  await new Promise((r) => setTimeout(r, 200));

  const second = await pool.query('select 1 as ok');
  assert.strictEqual(second.rows[0].ok, '1');

  await pool.end();
  await fake.close();
  // eslint-disable-next-line no-console
  console.log('✓ idle pool drop is handled; next query succeeds');
}

function testChildProcessSurvivesIdleDrop() {
  // Separate process so an unhandled pool 'error' would actually exit non-zero.
  const script = `
    const net = require('net');
    const { getSharedPool } = require(${JSON.stringify(
      path.join(__dirname, '..', 'src', 'agent', 'pg.js')
    )});
    function writeMsg(socket, type, body) {
      const len = Buffer.alloc(4);
      len.writeInt32BE(body.length + 4, 0);
      socket.write(Buffer.concat([Buffer.from(type), len, body]));
    }
    function ready(socket) { writeMsg(socket, 'Z', Buffer.from([0x49])); }
    function authOk(socket) {
      const b = Buffer.alloc(4); b.writeInt32BE(0, 0);
      writeMsg(socket, 'R', b);
      writeMsg(socket, 'K', Buffer.alloc(8));
      ready(socket);
    }
    function respond(socket) {
      const name = Buffer.from('ok\\0');
      const rest = Buffer.alloc(18);
      rest.writeInt32BE(25, 6); rest.writeInt16BE(-1, 10); rest.writeInt32BE(-1, 12);
      writeMsg(socket, 'T', Buffer.concat([Buffer.from([0x00, 0x01]), name, rest]));
      const val = Buffer.from('1');
      const l = Buffer.alloc(4); l.writeInt32BE(1, 0);
      writeMsg(socket, 'D', Buffer.concat([Buffer.from([0x00, 0x01]), l, val]));
      writeMsg(socket, 'C', Buffer.from('SELECT 1\\0'));
      ready(socket);
    }
    let clientSocket = null;
    const server = net.createServer((socket) => {
      clientSocket = socket;
      let buf = Buffer.alloc(0);
      let started = false;
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!started) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          buf = buf.slice(len);
          started = true;
          authOk(socket);
        }
        while (buf.length >= 5) {
          const type = String.fromCharCode(buf[0]);
          const len = buf.readInt32BE(1);
          if (buf.length < 1 + len) break;
          buf = buf.slice(1 + len);
          if (type === 'Q') respond(socket);
        }
      });
    });
    server.listen(0, '127.0.0.1', async () => {
      const port = server.address().port;
      const pool = getSharedPool('postgres://u:p@localhost:' + port + '/db');
      await pool.query('select 1');
      clientSocket.destroy();
      await new Promise((r) => setTimeout(r, 300));
      await pool.query('select 1');
      await pool.end();
      server.close();
      process.exit(0);
    });
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.strictEqual(
    result.status,
    0,
    `child should survive idle drop; status=${result.status} stderr=${result.stderr}`
  );
  // eslint-disable-next-line no-console
  console.log('✓ child process survives idle pool client drop');
}

async function main() {
  testChildProcessSurvivesIdleDrop();
  await testIdleDropDoesNotCrashAndPoolRecovers();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
