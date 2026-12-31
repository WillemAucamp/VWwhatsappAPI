'use strict';

const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const { createInboundDedupe } = require('../webhook/inboundDedupe');
const diagnostics = require('../webhook/diagnostics');
const { downloadMedia } = require('../transport/whatsapp');
const {
  assertInboundMedia,
  sanitizeFilename,
  placeholderText,
  normalizeMime,
} = require('../agent/inboundMedia');

/**
 * Verify Meta X-Hub-Signature-256 against the raw request body.
 * @param {Buffer} rawBody
 * @param {string|undefined} signatureHeader
 * @param {string} appSecret
 */
function verifyWhatsAppSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || !rawBody || !signatureHeader) return false;
  const expected =
    'sha256=' +
    crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const left = Buffer.from(signatureHeader);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Normalize inbound Cloud API message to text + optional interactive reply id
 * and optional catalog product selection (inquiry / order).
 * Media messages include mediaId / mediaKind and skip FSM by default.
 * @returns {object|null}
 */
function extractInboundMessage(message) {
  if (!message || !message.from) return null;

  if (message.type === 'text') {
    const text = message.text && message.text.body;
    if (text == null) return null;
    const referred =
      message.context && message.context.referred_product
        ? message.context.referred_product
        : null;
    return {
      from: message.from,
      text: String(text),
      replyId: null,
      productRetailerId:
        referred && referred.product_retailer_id != null
          ? String(referred.product_retailer_id)
          : null,
      catalogId:
        referred && referred.catalog_id != null
          ? String(referred.catalog_id)
          : null,
      mediaKind: null,
    };
  }

  if (message.type === 'interactive') {
    const interactive = message.interactive || {};
    const reply =
      interactive.button_reply || interactive.list_reply || null;
    if (!reply) return null;
    const replyId = reply.id != null ? String(reply.id) : null;
    const text = reply.title != null ? String(reply.title) : '';
    if (!replyId && !text) return null;
    return {
      from: message.from,
      text,
      replyId,
      productRetailerId: null,
      catalogId: null,
      mediaKind: null,
    };
  }

  // Cart / order from catalog (customer added products and sent order).
  if (message.type === 'order') {
    const order = message.order || {};
    const items = Array.isArray(order.product_items) ? order.product_items : [];
    const first = items.find((item) => item && item.product_retailer_id);
    if (!first) return null;
    return {
      from: message.from,
      text: order.text != null ? String(order.text) : '',
      replyId: null,
      productRetailerId: String(first.product_retailer_id),
      catalogId:
        order.catalog_id != null ? String(order.catalog_id) : null,
      mediaKind: null,
    };
  }

  if (message.type === 'image') {
    const image = message.image || {};
    if (!image.id) return null;
    return {
      from: message.from,
      text: image.caption != null ? String(image.caption) : '',
      replyId: null,
      productRetailerId: null,
      catalogId: null,
      mediaKind: 'image',
      mediaId: String(image.id),
      mimeType: image.mime_type || null,
      filename: null,
      sha256: image.sha256 || null,
    };
  }

  if (message.type === 'document') {
    const doc = message.document || {};
    if (!doc.id) return null;
    return {
      from: message.from,
      text: doc.caption != null ? String(doc.caption) : '',
      replyId: null,
      productRetailerId: null,
      catalogId: null,
      mediaKind: 'document',
      mediaId: String(doc.id),
      mimeType: doc.mime_type || null,
      filename: doc.filename || null,
      sha256: doc.sha256 || null,
    };
  }

  return fallbackInbound(message);
}

function fallbackInbound(message) {
  if (!message || !message.from) return null;
  const type = String(message.type || 'unknown');
  let text = '';
  if (type === 'audio' || type === 'voice') text = '[Audio]';
  else if (type === 'video') text = '[Video]';
  else if (type === 'sticker') text = '[Sticker]';
  else if (type === 'location') {
    const loc = message.location || {};
    const label = loc.name || loc.address || '';
    text = label ? `[Location: ${label}]` : '[Location]';
  } else if (type === 'contacts') text = '[Contact]';
  else if (type === 'reaction') {
    const emoji = message.reaction && message.reaction.emoji;
    text = emoji ? `[Reaction: ${emoji}]` : '[Reaction]';
  } else if (type === 'button') {
    const btn = message.button || {};
    text = String(btn.text || btn.payload || '[Button]');
  } else if (type === 'system') text = '[WhatsApp system]';
  else text = `[WhatsApp ${type}]`;
  return {
    from: message.from,
    text,
    replyId: null,
    productRetailerId: null,
    catalogId: null,
    mediaKind: null,
    skipFsm: true,
    inboundType: type,
  };
}

/**
 * Coexistence: staff send from WhatsApp Business app → smb_message_echoes.
 * Customer phone is `to` (omitted for username/BSUID-only users — skip those).
 * @returns {{to: string, text: string, wamid: string|null}|null}
 */
function extractMessageEcho(echo) {
  if (!echo || echo.to == null || echo.to === '') return null;
  const to = String(echo.to).replace(/\D/g, '');
  if (!to) return null;

  const type = String(echo.type || 'unknown');
  let text = '';
  if (type === 'text') {
    const body = echo.text && echo.text.body;
    if (body == null || String(body) === '') return null;
    text = String(body);
  } else if (type === 'image') {
    const image = echo.image || {};
    const cap = image.caption != null ? String(image.caption).trim() : '';
    text = cap || '[Image]';
  } else if (type === 'document') {
    const doc = echo.document || {};
    const name = doc.filename ? String(doc.filename) : 'file';
    const cap = doc.caption != null ? String(doc.caption).trim() : '';
    text = cap ? `${cap}\n[Document: ${name}]` : `[Document: ${name}]`;
  } else if (type === 'audio' || type === 'voice') text = '[Audio]';
  else if (type === 'video') text = '[Video]';
  else if (type === 'sticker') text = '[Sticker]';
  else if (type === 'location') {
    const loc = echo.location || {};
    const label = loc.name || loc.address || '';
    text = label ? `[Location: ${label}]` : '[Location]';
  } else if (type === 'contacts') text = '[Contact]';
  else if (type === 'reaction') {
    const emoji = echo.reaction && echo.reaction.emoji;
    text = emoji ? `[Reaction: ${emoji}]` : '[Reaction]';
  } else if (type === 'edit') text = '[WhatsApp edit]';
  else if (type === 'revoke') text = '[WhatsApp revoke]';
  else text = `[WhatsApp ${type}]`;

  return {
    to,
    text,
    wamid: echo.id != null ? String(echo.id) : null,
  };
}

async function persistDeskRow(messageStore, row) {
  if (!messageStore || typeof messageStore.append !== 'function') return false;
  try {
    await messageStore.append(row);
    return true;
  } catch (err) {
    diagnostics.recordTranscriptAppendError(err);
    // eslint-disable-next-line no-console
    console.error('[webhook] transcript append failed', err.message);
    try {
      await messageStore.append({
        waNumber: row.waNumber,
        direction: row.direction || 'in',
        source: row.source || 'customer',
        text: String(row.text || '[message]') + ' (retry without extras)',
        wamid: row.wamid || null,
      });
      return true;
    } catch (err2) {
      diagnostics.recordTranscriptAppendError(err2);
      return false;
    }
  }
}

async function persistInboundMedia(inbound, messageStore, downloadFn) {
  const downloaded = await downloadFn(inbound.mediaId);
  const mimeType = normalizeMime(inbound.mimeType || downloaded.mimeType);
  const checked = assertInboundMedia({
    kind: inbound.mediaKind,
    mimeType,
    byteLength: downloaded.buffer.length,
  });
  const filename = sanitizeFilename(inbound.filename, checked.mimeType);
  const text = placeholderText({
    mediaKind: checked.mediaKind,
    filename,
    caption: inbound.text,
  });
  return messageStore.append({
    waNumber: inbound.from,
    direction: 'in',
    source: 'customer',
    text,
    replyId: null,
    wamid: inbound.wamid || null,
    mediaKind: checked.mediaKind,
    mediaMime: checked.mimeType,
    mediaFilename: filename,
    mediaByteLength: downloaded.buffer.length,
    mediaBuffer: downloaded.buffer,
  });
}

/**
 * Standard WhatsApp Cloud API webhook.
 * GET  /webhook — Meta verify handshake
 * POST /webhook — inbound text + interactive + image/document
 */
function createWebhookRouter({
  engine,
  verifyToken,
  appSecret,
  inboundDedupe,
  requireSignature,
  messageStore,
  downloadMediaFn,
} = {}) {
  const router = express.Router();
  const token = verifyToken || config.whatsapp.verifyToken;
  const secret =
    appSecret !== undefined ? appSecret : config.whatsapp.appSecret;
  const mustVerify =
    requireSignature !== undefined
      ? Boolean(requireSignature)
      : Boolean(secret) || config.nodeEnv === 'production';
  const dedupe = inboundDedupe || createInboundDedupe();
  const download = downloadMediaFn || downloadMedia;

  router.get('/', (req, res) => {
    const mode = req.query['hub.mode'];
    const challenge = req.query['hub.challenge'];
    const hubToken = req.query['hub.verify_token'];

    if (mode === 'subscribe' && hubToken === token) {
      return res.status(200).send(challenge);
    }
    return res.sendStatus(403);
  });

  router.post('/', async (req, res) => {
    diagnostics.touchPost();
    if (mustVerify) {
      if (!secret) {
        // eslint-disable-next-line no-console
        console.error(
          '[webhook] WHATSAPP_APP_SECRET required in production; rejecting POST'
        );
        diagnostics.rejectNoSecret();
        return res.sendStatus(503);
      }
      const signature = req.get('x-hub-signature-256');
      const rawBody = req.rawBody;
      if (!verifyWhatsAppSignature(rawBody, signature, secret)) {
        // eslint-disable-next-line no-console
        console.error(
          '[webhook] signature mismatch — WHATSAPP_APP_SECRET does not match this Meta app'
        );
        diagnostics.rejectSignature();
        return res.sendStatus(403);
      }
    }

    diagnostics.acceptPost();
    res.sendStatus(200);

    try {
      const body = req.body;
      if (!body || body.object !== 'whatsapp_business_account') return;

      const entries = body.entry || [];
      for (const entry of entries) {
        const changes = entry.changes || [];
        for (const change of changes) {
          const value = change.value || {};

          // Coexistence Business-app staff sends (must quiet the bot + land on desk).
          const echoes = value.message_echoes || [];
          for (const echo of echoes) {
            const outbound = extractMessageEcho(echo);
            if (!outbound) continue;
            diagnostics.recordInbound({
              from: outbound.to,
              type: `echo:${echo.type || 'unknown'}`,
            });
            const echoId = echo.id || null;
            if (!dedupe.begin(echoId)) continue;
            try {
              const saved = await persistDeskRow(messageStore, {
                waNumber: outbound.to,
                direction: 'out',
                source: 'agent',
                text: outbound.text,
                wamid: outbound.wamid,
              });
              if (messageStore && !saved) {
                throw new Error('transcript append failed for smb_message_echo');
              }
              if (engine && typeof engine.takeOver === 'function') {
                await engine.takeOver(outbound.to, { silent: true });
              }
              diagnostics.recordHandled();
              dedupe.commit(echoId);
            } catch (err) {
              diagnostics.recordHandleError(err);
              dedupe.release(echoId);
              // eslint-disable-next-line no-console
              console.error('[webhook] smb_message_echo processing error', {
                messageId: echoId,
                to: outbound.to,
                message: err && err.message ? err.message : String(err),
              });
            }
          }

          const messages = value.messages || [];
          for (const message of messages) {
            const inbound = extractInboundMessage(message);
            if (!inbound) continue;
            inbound.wamid = message.id || null;
            diagnostics.recordInbound({
              from: inbound.from,
              type: message.type,
            });
            if (inbound.skipFsm) {
              diagnostics.recordSkippedInboundType(inbound.inboundType || message.type);
            }

            // Customer media: store for the desk, skip FSM (do not treat as menu answers).
            if (inbound.mediaKind) {
              if (!dedupe.begin(message.id)) continue;
              try {
                if (messageStore) {
                  await persistInboundMedia(inbound, messageStore, download);
                }
                diagnostics.recordHandled();
                dedupe.commit(message.id);
              } catch (err) {
                diagnostics.recordHandleError(err);
                dedupe.release(message.id);
                // Still leave a placeholder so staff see that something arrived.
                await persistDeskRow(messageStore, {
                  waNumber: inbound.from,
                  direction: 'in',
                  source: 'customer',
                  text:
                    placeholderText({
                      mediaKind: inbound.mediaKind,
                      filename: inbound.filename,
                      caption: inbound.text,
                    }) + ' (media unavailable)',
                  wamid: message.id || null,
                });
                // eslint-disable-next-line no-console
                console.error('[webhook] inbound media processing error', {
                  messageId: message.id,
                  from: inbound.from,
                  message: err && err.message ? err.message : String(err),
                });
              }
              continue;
            }

            if (inbound.skipFsm) {
              if (!dedupe.begin(message.id)) continue;
              try {
                const saved = await persistDeskRow(messageStore, {
                  waNumber: inbound.from,
                  direction: 'in',
                  source: 'customer',
                  text: inbound.text,
                  wamid: message.id || null,
                });
                if (messageStore && !saved) {
                  // Nothing was stored and no FSM reply went out, so let Meta retry.
                  throw new Error(
                    `transcript append failed for ${inbound.inboundType || message.type}`
                  );
                }
                diagnostics.recordHandled();
                dedupe.commit(message.id);
              } catch (err) {
                diagnostics.recordHandleError(err);
                dedupe.release(message.id);
              }
              continue;
            }

            if (messageStore) {
              await persistDeskRow(messageStore, {
                waNumber: inbound.from,
                direction: 'in',
                source: 'customer',
                text: inbound.replyId
                  ? `${inbound.text}${inbound.text ? ' ' : ''}[${inbound.replyId}]`
                  : inbound.text,
                replyId: inbound.replyId,
                wamid: message.id || null,
              });
            }
            if (!dedupe.begin(message.id)) continue;
            try {
              await engine.handleInbound(inbound.from, inbound.text, {
                replyId: inbound.replyId,
                productRetailerId: inbound.productRetailerId,
                catalogId: inbound.catalogId,
              });
              diagnostics.recordHandled();
              dedupe.commit(message.id);
            } catch (err) {
              diagnostics.recordHandleError(err);
              if (err && (err.status || err.response)) {
                diagnostics.recordSendError(err);
              }
              dedupe.release(message.id);
              // eslint-disable-next-line no-console
              console.error('[webhook] message processing error', {
                messageId: message.id,
                from: inbound.from,
                message: err && err.message ? err.message : String(err),
                response: err && err.response ? err.response : undefined,
              });
            }
          }
        }
      }
    } catch (err) {
      diagnostics.recordHandleError(err);
      // eslint-disable-next-line no-console
      console.error('[webhook] processing error', err);
    }
  });

  return router;
}

module.exports = {
  createWebhookRouter,
  verifyWhatsAppSignature,
  extractInboundMessage,
  extractMessageEcho,
  persistInboundMedia,
};
