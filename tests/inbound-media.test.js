'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const {
  extractInboundMessage,
  createWebhookRouter,
  persistInboundMedia,
} = require('../src/routes/webhook');
const { createInboundDedupe } = require('../src/webhook/inboundDedupe');
const { createMessageStore } = require('../src/agent/messageStore');
const {
  resolveInboundMime,
  isAllowedInboundMime,
} = require('../src/agent/inboundMedia');
const { MemorySessionStore } = require('../src/session/store');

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

function testResolveInboundMimePrefersGraphWhenWebhookGeneric() {
  assert.strictEqual(
    resolveInboundMime('document', 'application/octet-stream', 'application/pdf'),
    'application/pdf'
  );
  assert.strictEqual(
    resolveInboundMime(
      'document',
      'application/zip',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.strictEqual(
    resolveInboundMime('image', 'application/octet-stream', 'image/jpeg'),
    'image/jpeg'
  );
  // Allowlisted webhook MIME still wins.
  assert.strictEqual(
    resolveInboundMime('document', 'application/pdf', 'application/octet-stream'),
    'application/pdf'
  );
  assert.strictEqual(isAllowedInboundMime('document', 'application/octet-stream'), false);
  assert.strictEqual(isAllowedInboundMime('document', 'application/pdf'), true);
  // eslint-disable-next-line no-console
  console.log('✓ resolveInboundMime falls back to Graph when webhook MIME is generic');
}

async function testPersistUsesGraphMimeWhenWebhookOctetStream() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-mime-'));
  const messageStore = createMessageStore(dir);
  const pdf = Buffer.from('%PDF-1.4 payslip bytes');
  const inbound = extractInboundMessage({
    from: '27829990021',
    type: 'document',
    document: {
      id: 'mid.pdf.generic',
      mime_type: 'application/octet-stream',
      filename: 'Payslip.pdf',
    },
  });
  inbound.wamid = 'wamid.pdf.generic';
  try {
    await persistInboundMedia(inbound, messageStore, async () => ({
      buffer: pdf,
      mimeType: 'application/pdf',
    }));
    const messages = await messageStore.listMessages('27829990021');
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].hasMedia, true);
    assert.strictEqual(messages[0].mediaMime, 'application/pdf');
    assert.strictEqual(messages[0].mediaByteLength, pdf.length);
    assert.ok(!String(messages[0].text).includes('media unavailable'));
    const media = await messageStore.readMedia('27829990021', messages[0].id);
    assert.ok(media);
    assert.strictEqual(media.buffer.length, pdf.length);

    // Image labeled as octet-stream on the webhook must also keep bytes.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const imageInbound = extractInboundMessage({
      from: '27829990022',
      type: 'image',
      image: { id: 'mid.img.generic', mime_type: 'application/octet-stream' },
    });
    await persistInboundMedia(imageInbound, messageStore, async () => ({
      buffer: jpeg,
      mimeType: 'image/jpeg',
    }));
    const images = await messageStore.listMessages('27829990022');
    assert.strictEqual(images[0].hasMedia, true);
    assert.strictEqual(images[0].mediaMime, 'image/jpeg');
    // eslint-disable-next-line no-console
    console.log('✓ persistInboundMedia keeps bytes when webhook MIME is application/octet-stream');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testWebhookE2EGenericMimeStoresDocument() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-generic-e2e-'));
  const messageStore = createMessageStore(dir);
  const pdf = Buffer.from('%PDF-1.4 license scan');
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }));
  app.use(
    '/webhook',
    createWebhookRouter({
      engine: { handleInbound: async () => {} },
      requireSignature: false,
      inboundDedupe: createInboundDedupe(),
      messageStore,
      downloadMediaFn: async () => ({
        buffer: pdf,
        mimeType: 'application/pdf',
        fileSize: pdf.length,
      }),
    })
  );
  const { server, port } = await listen(app);
  try {
    const res = await postJson(port, '/webhook', {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.doc.octet',
                    from: '27829990023',
                    type: 'document',
                    document: {
                      id: 'mid.doc.octet',
                      mime_type: 'application/octet-stream',
                      filename: 'license.pdf',
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    assert.strictEqual(res.status, 200);
    await new Promise((r) => setTimeout(r, 50));
    const messages = await messageStore.listMessages('27829990023');
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].hasMedia, true);
    assert.strictEqual(messages[0].mediaMime, 'application/pdf');
    assert.ok(!String(messages[0].text).includes('media unavailable'));
    // eslint-disable-next-line no-console
    console.log('✓ webhook e2e stores PDF when Meta labels it application/octet-stream');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  testExtractImageAndDocument();
  testResolveInboundMimePrefersGraphWhenWebhookGeneric();
  await testPersistUsesGraphMimeWhenWebhookOctetStream();
  await testWebhookE2EGenericMimeStoresDocument();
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
