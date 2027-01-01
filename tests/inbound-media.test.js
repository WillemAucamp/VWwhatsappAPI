'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const {
  extractInboundMessage,
  createWebhookRouter,
} = require('../src/routes/webhook');
const {
  assertInboundMedia,
  extensionForMime,
} = require('../src/agent/inboundMedia');
const { createInboundDedupe } = require('../src/webhook/inboundDedupe');
const { createMessageStore } = require('../src/agent/messageStore');
const { MemorySessionStore } = require('../src/session/store');

const PPTX_MIME =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const PPT_MIME = 'application/vnd.ms-powerpoint';

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ server, port: server.address().port }));
  });
}

async function postJson(port, urlPath, body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res;
}

function testExtractImageAndDocument() {
  const image = extractInboundMessage({
    from: '27821234567',
    type: 'image',
    image: { id: 'media.img', mime_type: 'image/jpeg', caption: 'My car' },
  });
  assert.strictEqual(image.mediaKind, 'image');
  assert.strictEqual(image.mediaId, 'media.img');
  assert.strictEqual(image.text, 'My car');

  const doc = extractInboundMessage({
    from: '27821234567',
    type: 'document',
    document: {
      id: 'media.doc',
      mime_type: 'application/pdf',
      filename: 'quote.pdf',
    },
  });
  assert.strictEqual(doc.mediaKind, 'document');
  assert.strictEqual(doc.filename, 'quote.pdf');
  assert.strictEqual(doc.mediaId, 'media.doc');

  assert.strictEqual(
    extractInboundMessage({ from: '27821234567', type: 'audio', audio: { id: 'x' } }).text,
    '[Audio]'
  );
  assert.strictEqual(
    extractInboundMessage({ from: '27821234567', type: 'audio', audio: { id: 'x' } }).skipFsm,
    true
  );
  const loc = extractInboundMessage({
    from: '27821234567',
    type: 'location',
    location: { name: 'Melrose Arch' },
  });
  assert.strictEqual(loc.text, '[Location: Melrose Arch]');
  assert.strictEqual(loc.skipFsm, true);
  // eslint-disable-next-line no-console
  console.log('✓ extractInboundMessage stores image/document and placeholder types');
}

function testPowerPointMimeAllowlist() {
  const pptx = assertInboundMedia({
    kind: 'document',
    mimeType: PPTX_MIME,
    byteLength: 4096,
  });
  assert.strictEqual(pptx.mimeType, PPTX_MIME);
  assert.strictEqual(pptx.mediaKind, 'document');
  assert.strictEqual(extensionForMime(PPTX_MIME), 'pptx');

  const ppt = assertInboundMedia({
    kind: 'document',
    mimeType: PPT_MIME,
    byteLength: 2048,
  });
  assert.strictEqual(ppt.mimeType, PPT_MIME);
  assert.strictEqual(extensionForMime(PPT_MIME), 'ppt');
  // eslint-disable-next-line no-console
  console.log('✓ Meta PowerPoint MIME types are allowed for inbound documents');
}

async function testWebhookStoresPowerPointDocument() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-pptx-'));
  const messageStore = createMessageStore(dir);
  const handled = [];
  const engine = {
    handleInbound: async (from, text) => {
      handled.push({ from, text });
    },
  };
  // Minimal ZIP/PPTX-shaped payload; content is irrelevant past the allowlist.
  const pptxBytes = Buffer.from('PK\x03\x04fake-pptx-for-allowlist-test');
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }));
  app.use(
    '/webhook',
    createWebhookRouter({
      engine,
      requireSignature: false,
      inboundDedupe: createInboundDedupe(),
      messageStore,
      downloadMediaFn: async () => ({
        buffer: pptxBytes,
        mimeType: PPTX_MIME,
        fileSize: pptxBytes.length,
      }),
    })
  );

  const { server, port } = await listen(app);
  try {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.pptx.1',
                    from: '27829990042',
                    type: 'document',
                    document: {
                      id: 'mid.pptx',
                      mime_type: PPTX_MIME,
                      filename: 'Offer-deck.pptx',
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const res = await postJson(port, '/webhook', payload);
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(handled.length, 0, 'FSM must not run for inbound documents');
    const messages = await messageStore.listMessages('27829990042');
    assert.strictEqual(messages.length, 1);
    assert.ok(
      !String(messages[0].text).includes('media unavailable'),
      'pptx must not degrade to media-unavailable placeholder'
    );
    assert.strictEqual(messages[0].mediaKind, 'document');
    assert.strictEqual(messages[0].hasMedia, true);
    assert.strictEqual(messages[0].mediaMime, PPTX_MIME);
    assert.strictEqual(messages[0].mediaFilename, 'Offer-deck.pptx');
    const media = await messageStore.readMedia('27829990042', messages[0].id);
    assert.ok(media);
    assert.strictEqual(media.buffer.length, pptxBytes.length);
    // eslint-disable-next-line no-console
    console.log('✓ webhook stores inbound PowerPoint (.pptx) bytes for the desk');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testWebhookStoresMediaAndSkipsFsm() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-media-'));
  const messageStore = createMessageStore(dir);
  const handled = [];
  const engine = {
    handleInbound: async (from, text) => {
      handled.push({ from, text });
    },
  };
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }));
  app.use(
    '/webhook',
    createWebhookRouter({
      engine,
      requireSignature: false,
      inboundDedupe: createInboundDedupe(),
      messageStore,
      downloadMediaFn: async () => ({
        buffer: png,
        mimeType: 'image/png',
        fileSize: png.length,
      }),
    })
  );

  const { server, port } = await listen(app);
  try {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.media.1',
                    from: '27829990001',
                    type: 'image',
                    image: { id: 'mid.1', mime_type: 'image/png' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const res = await postJson(port, '/webhook', payload);
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(handled.length, 0, 'FSM must not run for inbound media');
    const messages = await messageStore.listMessages('27829990001');
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].mediaKind, 'image');
    assert.strictEqual(messages[0].hasMedia, true);
    assert.strictEqual(messages[0].text, '[Image]');
    const media = await messageStore.readMedia('27829990001', messages[0].id);
    assert.ok(media);
    assert.ok(media.buffer.length > 0);
    // eslint-disable-next-line no-console
    console.log('✓ webhook stores inbound image and skips FSM');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testWebhookStoresAudioWithoutFsm() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-audio-'));
  const messageStore = createMessageStore(dir);
  const handled = [];
  const engine = {
    handleInbound: async (from, text) => {
      handled.push({ from, text });
    },
  };
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }));
  app.use(
    '/webhook',
    createWebhookRouter({
      engine,
      requireSignature: false,
      inboundDedupe: createInboundDedupe(),
      messageStore,
    })
  );

  const { server, port } = await listen(app);
  try {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.audio.1',
                    from: '27829990009',
                    type: 'audio',
                    audio: { id: 'mid.audio', mime_type: 'audio/ogg' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const res = await postJson(port, '/webhook', payload);
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(handled.length, 0, 'FSM must not run for audio placeholders');
    const messages = await messageStore.listMessages('27829990009');
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].text, '[Audio]');
    // eslint-disable-next-line no-console
    console.log('✓ webhook stores inbound audio placeholder and skips FSM');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testPersistRetriesWithoutExtras() {
  const saved = [];
  let calls = 0;
  const messageStore = {
    append: async (row) => {
      calls += 1;
      if (calls === 1) {
        throw new Error('column media_kind does not exist');
      }
      saved.push(row);
      return row;
    },
  };
  const engine = { handleInbound: async () => {} };
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }));
  app.use(
    '/webhook',
    createWebhookRouter({
      engine,
      requireSignature: false,
      inboundDedupe: createInboundDedupe(),
      messageStore,
    })
  );
  const { server, port } = await listen(app);
  try {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.retry.1',
                    from: '27829990008',
                    type: 'text',
                    text: { body: 'hi' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const res = await postJson(port, '/webhook', payload);
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(calls >= 2, 'append retries after first failure');
    assert.ok(saved.length >= 1, 'retry without extras is stored');
    assert.ok(String(saved[0].text).includes('hi'));
    // eslint-disable-next-line no-console
    console.log('✓ webhook retries transcript persist without extras');
  } finally {
    server.close();
  }
}

async function testFailedPlaceholderPersistAllowsMetaRetry() {
  const attempts = [];
  const messageStore = {
    append: async (row) => {
      attempts.push(row);
      throw new Error('postgres unavailable');
    },
  };
  const engine = { handleInbound: async () => {} };
  const dedupe = createInboundDedupe();
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }));
  app.use(
    '/webhook',
    createWebhookRouter({
      engine,
      requireSignature: false,
      inboundDedupe: dedupe,
      messageStore,
    })
  );
  const { server, port } = await listen(app);
  try {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.audio.lost',
                    from: '27829990007',
                    type: 'audio',
                    audio: { id: 'mid.lost', mime_type: 'audio/ogg' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    await postJson(port, '/webhook', payload);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(attempts.length >= 1, 'append was attempted');
    assert.ok(
      dedupe.begin('wamid.audio.lost'),
      'failed placeholder must stay unclaimed so a Meta retry can store it'
    );
    // eslint-disable-next-line no-console
    console.log('✓ failed placeholder persist leaves wamid open for Meta retry');
  } finally {
    server.close();
  }
}

async function main() {
  testExtractImageAndDocument();
  testPowerPointMimeAllowlist();
  await testWebhookStoresPowerPointDocument();
  await testWebhookStoresMediaAndSkipsFsm();
  await testWebhookStoresAudioWithoutFsm();
  await testPersistRetriesWithoutExtras();
  await testFailedPlaceholderPersistAllowsMetaRetry();
  // eslint-disable-next-line no-console
  console.log('\ninbound media tests passed.');
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
