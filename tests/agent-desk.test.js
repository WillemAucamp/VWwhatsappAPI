'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

// Ensure desk password before config is first required by app modules in this process.
process.env.AGENT_DESK_ENABLED = 'true';
process.env.AGENT_DESK_PASSWORD = 'desk-secret';

const config = require('../src/config');
config.agent.deskEnabled = true;
config.agent.deskPassword = 'desk-secret';

const { createMessageStore } = require('../src/agent/messageStore');
const { createShortcutStore } = require('../src/agent/shortcutStore');
const { createLabelStore } = require('../src/agent/labelStore');
const { createChatReadStore } = require('../src/agent/chatReadStore');
const {
  createAgentRouter,
  buildContentDispositionHeader,
} = require('../src/agent/routes');
const { MemorySessionStore } = require('../src/session/store');
const { FsmEngine } = require('../src/engine/fsmEngine');

class CapturingLogger {
  async logLead() { return {}; }
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ server, port: server.address().port }));
  });
}

function authHeaders() {
  return {
    Authorization: 'Bearer desk-secret',
    'Content-Type': 'application/json',
  };
}

async function testMessageStoreAndApis() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tx-'));
  const shortcutsPath = path.join(dir, 'shortcuts.json');
  const labelsPath = path.join(dir, 'labels.json');
  const chatReadsPath = path.join(dir, 'chat_reads.json');
  const messageStore = createMessageStore(dir);
  const shortcutStore = createShortcutStore(shortcutsPath);
  const labelStore = createLabelStore(labelsPath);
  const chatReadStore = createChatReadStore(chatReadsPath);
  const sessionStore = new MemorySessionStore();
  const outbound = [];

  const engine = new FsmEngine({
    sessionStore,
    leadLogger: new CapturingLogger(),
    sendMessage: async (to, payload) => {
      outbound.push({ to, payload });
      return { messages: [{ id: 'wamid.out' }] };
    },
    notifyAgent: async () => ({ delivered: false }),
  });

  await messageStore.append({
    waNumber: '27821234567',
    direction: 'in',
    source: 'customer',
    text: 'hello',
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/agent',
    createAgentRouter({
      engine,
      sessionStore,
      messageStore,
      shortcutStore,
      labelStore,
      chatReadStore,
      sendMessage: async (to, payload) => {
        outbound.push({ to, payload });
        return { messages: [{ id: 'wamid.agent' }] };
      },
    })
  );

  const { server, port } = await listen(app);
  try {
    const unauthorized = await fetch(`http://127.0.0.1:${port}/agent/api/chats`);
    assert.strictEqual(unauthorized.status, 401);

    const login = await fetch(`http://127.0.0.1:${port}/agent/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'desk-secret' }),
    });
    assert.strictEqual(login.status, 200);

    const chats = await fetch(`http://127.0.0.1:${port}/agent/api/chats`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    assert.strictEqual(chats.chats.length, 1);
    assert.strictEqual(chats.chats[0].waNumber, '27821234567');
    assert.strictEqual(chats.chats[0].unreadCount, 1);

    const suffixSearch = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats?q=821234567`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.ok(
      suffixSearch.chats.find((c) => c.waNumber === '27821234567'),
      'suffix digits find the stored international number'
    );
    const localZeroSearch = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats?q=0821234567`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.ok(
      localZeroSearch.chats.find((c) => c.waNumber === '27821234567'),
      '0 + local mobile finds 27… stored chat'
    );

    const listChats = () =>
      fetch(`http://127.0.0.1:${port}/agent/api/chats`, {
        headers: { Authorization: 'Bearer desk-secret' },
      }).then((r) => r.json());
    const postRead = (wa, body) =>
      fetch(`http://127.0.0.1:${port}/agent/api/chats/${wa}/read`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(body || {}),
      }).then((r) => r.json());

    // Reading a thread must not move the cursor: the 5s desk poll calls this.
    const threadOpen = await fetch(`http://127.0.0.1:${port}/agent/api/chats/27821234567`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    assert.strictEqual(threadOpen.lastReadAt, null);
    assert.strictEqual(threadOpen.messages.length, 1);
    const stillUnread = await listChats();
    assert.strictEqual(stillUnread.chats[0].unreadCount, 1);

    // Rule 2: opening the chat marks it read, takeover or not.
    const opened = await postRead('27821234567', { force: true });
    assert.strictEqual(opened.forcedUnread, false);
    assert.ok(opened.lastReadAt);
    const chatsAfterRead = await listChats();
    assert.strictEqual(chatsAfterRead.chats[0].unreadCount, 0);

    // Rule 3: manual unread sticks; a background refresh must not clear it.
    const markedUnread = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567/unread`,
      { method: 'POST', headers: authHeaders(), body: '{}' }
    ).then(async (r) => {
      assert.strictEqual(r.status, 200);
      return r.json();
    });
    assert.strictEqual(markedUnread.forcedUnread, true);
    const chatsForcedUnread = await listChats();
    assert.ok(chatsForcedUnread.chats[0].unreadCount >= 1);
    assert.strictEqual(chatsForcedUnread.chats[0].forcedUnread, true);

    const pollRead = await postRead('27821234567', { force: false });
    assert.strictEqual(pollRead.skipped, 'forced_unread');
    const stillForced = await listChats();
    assert.strictEqual(stillForced.chats[0].forcedUnread, true);
    assert.ok(stillForced.chats[0].unreadCount >= 1);

    // Clicking the chat again is an explicit open, so it clears the manual flag.
    await postRead('27821234567', { force: true });
    const clearedAgain = await listChats();
    assert.strictEqual(clearedAgain.chats[0].forcedUnread, false);
    assert.strictEqual(clearedAgain.chats[0].unreadCount, 0);

    // Rule 1: a bot reply makes the chat unread again; agent sends do not.
    await messageStore.append({
      waNumber: '27821234567',
      direction: 'out',
      source: 'bot',
      text: 'Bot follow-up nobody has reviewed',
    });
    const afterBot = await listChats();
    assert.strictEqual(
      afterBot.chats[0].unreadCount,
      1,
      'bot reply must show as unread for staff'
    );
    await postRead('27821234567', { force: true });
    await messageStore.append({
      waNumber: '27821234567',
      direction: 'out',
      source: 'agent',
      text: 'Agent typed this on the desk',
    });
    const afterAgent = await listChats();
    assert.strictEqual(
      afterAgent.chats[0].unreadCount,
      0,
      'the desk agent already read what they sent'
    );

    await messageStore.append({
      waNumber: '27821234567',
      direction: 'in',
      source: 'customer',
      text: 'still here',
      at: new Date(Date.now() + 1000).toISOString(),
    });
    await messageStore.append({
      waNumber: '27829998877',
      direction: 'in',
      source: 'customer',
      text: 'another lead',
    });
    const chatsUnread = await fetch(`http://127.0.0.1:${port}/agent/api/chats`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    const primary = chatsUnread.chats.find((c) => c.waNumber === '27821234567');
    const other = chatsUnread.chats.find((c) => c.waNumber === '27829998877');
    // Marked unread (epoch cursor) + new inbound → at least the new messages count.
    assert.ok(primary.unreadCount >= 1);
    assert.strictEqual(other.unreadCount, 1);

    // Bot reply must not clear unread on a chat the agent has not opened.
    await messageStore.append({
      waNumber: '27829998877',
      direction: 'out',
      source: 'bot',
      text: 'Welcome menu',
      at: new Date(Date.now() + 2000).toISOString(),
    });
    const chatsAfterBot = await fetch(`http://127.0.0.1:${port}/agent/api/chats`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    const otherAfterBot = chatsAfterBot.chats.find((c) => c.waNumber === '27829998877');
    assert.strictEqual(otherAfterBot.lastSource, 'bot');
    assert.ok(otherAfterBot.unreadCount >= 1);
    // No live session → this is the bot, not an "unknown" speaker.
    assert.strictEqual(otherAfterBot.status, 'bot');
    assert.strictEqual(otherAfterBot.agentTakenOver, false);

    assert.deepStrictEqual(chats.chats[0].labelIds, []);

    const reply = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567/reply`,
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ text: 'Hi from desk' }),
      }
    );
    assert.strictEqual(reply.status, 200);
    const session = await sessionStore.get('27821234567');
    assert.strictEqual(session.status, 'quiet');
    assert.strictEqual(session.agentTakenOver, true);
    const deskReplies = outbound.filter((o) => o.payload.text === 'Hi from desk');
    assert.strictEqual(deskReplies.length, 1, 'agent reply must Graph-send exactly once');
    // Takeover from /reply is silent — no extra bot notice.
    assert.ok(
      !outbound.some(
        (o) =>
          o.payload.meta &&
          o.payload.meta.source === 'agent_takeover' &&
          o.payload.text &&
          o.payload.text.includes("I've got you")
      )
    );

    await fetch(`http://127.0.0.1:${port}/agent/api/chats/27821234567/release`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    const after = await sessionStore.get('27821234567');
    assert.strictEqual(after.agentTakenOver, false);
    assert.strictEqual(after.currentState, 'GREETING');

    // Shortcuts
    const shortcuts = await fetch(`http://127.0.0.1:${port}/agent/api/shortcuts`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    assert.ok(shortcuts.shortcuts.length >= 3);
    assert.ok(shortcuts.shortcuts.some((s) => s.key === 'greeting'));

    const created = await fetch(`http://127.0.0.1:${port}/agent/api/shortcuts`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ key: '/Thanks', text: 'Thank you for contacting VW Melrose.' }),
    }).then(async (r) => {
      assert.strictEqual(r.status, 201);
      return r.json();
    });
    assert.strictEqual(created.shortcut.key, 'thanks');

    const multilineBody = [
      'How vehicle finance works',
      '',
      '🏛️ The dealership doesn\'t decide your instalment.',
      '',
      '👉 Your age',
      '👉 Whether you pay on time',
    ].join('\n');
    const multi = await fetch(`http://127.0.0.1:${port}/agent/api/shortcuts`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ key: 'finance', text: multilineBody + '\r\n' }),
    }).then(async (r) => {
      assert.strictEqual(r.status, 201);
      return r.json();
    });
    assert.ok(multi.shortcut.text.includes('\n\n'));
    assert.ok(multi.shortcut.text.includes('👉 Your age\n👉 Whether you pay on time'));
    assert.strictEqual(multi.shortcut.text.includes('\r'), false);

    const updated = await fetch(
      `http://127.0.0.1:${port}/agent/api/shortcuts/${created.shortcut.id}`,
      {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({ text: 'Thanks — chat soon!' }),
      }
    ).then((r) => r.json());
    assert.strictEqual(updated.shortcut.text, 'Thanks — chat soon!');

    const del = await fetch(
      `http://127.0.0.1:${port}/agent/api/shortcuts/${created.shortcut.id}`,
      { method: 'DELETE', headers: { Authorization: 'Bearer desk-secret' } }
    );
    assert.strictEqual(del.status, 200);
    await fetch(
      `http://127.0.0.1:${port}/agent/api/shortcuts/${multi.shortcut.id}`,
      { method: 'DELETE', headers: { Authorization: 'Bearer desk-secret' } }
    );

    // Collapsed one-line bodies (from the old text input) are repaired on load.
    const collapsed =
      "How vehicle finance works 🏛️ The dealership doesn't decide your instalment or interest rate — that's entirely up to the bank. 📊 Your instalment depends heavily on your credit profile. This isn't just your credit score — it includes things like: 👉 Your age 👉 Whether you pay your accounts on time each month 👉 How much of your available credit you're using (ideally under 50%) 👉 How diverse your credit accounts are 👉 How long you've been employed 🚗 It also depends on the vehicle you choose: 👉 New and used vehicles fall into different risk categories 👉 Banks apply different scoring criteria to each, which affects the interest rate you're offered Because of all these variables, we won't know your exact instalment until the bank runs your inquiry 📋. What I can do is get the ball rolling by inquiring so we can see exactly what you qualify for";
    const existing = JSON.parse(fs.readFileSync(shortcutsPath, 'utf8'));
    existing.shortcuts.push({
      id: 'sc_collapsed_finance',
      key: 'financehelp',
      text: collapsed,
      updatedAt: '2026-09-09T00:00:00.000Z',
    });
    fs.writeFileSync(shortcutsPath, `${JSON.stringify(existing, null, 2)}\n`);
    const repairedList = await fetch(`http://127.0.0.1:${port}/agent/api/shortcuts`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    const repaired = repairedList.shortcuts.find((s) => s.key === 'financehelp');
    assert.ok(repaired, 'repaired finance shortcut present');
    assert.ok(repaired.text.includes('\n🏛️ '));
    assert.ok(repaired.text.includes('\n👉 Your age\n👉 Whether you pay'));
    assert.ok(repaired.text.includes('\n🚗 It also depends'));
    assert.ok(repaired.text.includes('\nBecause of all these variables'));
    assert.ok(repaired.text.includes('\nWhat I can do is get the ball rolling'));
    assert.strictEqual(repaired.text.includes(' 👉 '), false);
    await fetch(
      `http://127.0.0.1:${port}/agent/api/shortcuts/${repaired.id}`,
      { method: 'DELETE', headers: { Authorization: 'Bearer desk-secret' } }
    );

    // Labels
    const labels = await fetch(`http://127.0.0.1:${port}/agent/api/labels`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    assert.ok(labels.labels.length >= 6);
    const cemented = labels.labels.find((l) => l.name === 'Unqualified');
    assert.ok(cemented);

    const newLabel = await fetch(`http://127.0.0.1:${port}/agent/api/labels`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Trade-in', color: '#067647' }),
    }).then(async (r) => {
      assert.strictEqual(r.status, 201);
      return r.json();
    });
    assert.strictEqual(newLabel.label.name, 'Trade-in');

    // Recreate after delete (same name) — desk must be able to add again.
    await fetch(`http://127.0.0.1:${port}/agent/api/labels/${newLabel.label.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => assert.strictEqual(r.status, 200));
    const recreated = await fetch(`http://127.0.0.1:${port}/agent/api/labels`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name: 'Trade-in', color: '#067647' }),
    }).then(async (r) => {
      assert.strictEqual(r.status, 201);
      return r.json();
    });
    assert.strictEqual(recreated.label.name, 'Trade-in');
    assert.notStrictEqual(recreated.label.id, newLabel.label.id);

    const assign = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567/labels`,
      {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({ labelIds: [cemented.id, recreated.label.id] }),
      }
    ).then((r) => r.json());
    assert.strictEqual(assign.labelIds.length, 2);

    const chatsLabeled = await fetch(`http://127.0.0.1:${port}/agent/api/chats`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    const labeled = chatsLabeled.chats.find((c) => c.waNumber === '27821234567');
    assert.ok(labeled);
    assert.strictEqual(labeled.labels.length, 2);
    assert.ok(labeled.labels.some((l) => l.name === 'Unqualified'));

    const thread = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.deepStrictEqual(thread.labelIds.sort(), [cemented.id, recreated.label.id].sort());

    await messageStore.append({
      waNumber: '27829990001',
      direction: 'out',
      source: 'bot',
      text: "Unfortunately a license is a must for vehicle finance — the only times you can use someone else's license would be for the following reasons:",
    });
    const chatsInferred = await fetch(`http://127.0.0.1:${port}/agent/api/chats`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    const inferredChat = chatsInferred.chats.find((c) => c.waNumber === '27829990001');
    assert.ok(inferredChat, 'transcript-only chat is listed');
    const threadInferred = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27829990001`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.ok(
      threadInferred.labels.some((l) => l.name === 'No License'),
      'No License is applied when the thread is opened'
    );

    // Inbox must not load every transcript (that timed out live and blanked the desk).
    // When the preview is not the labeling bot line, labels wait for thread open.
    let listMessageCalls = 0;
    const realListMessages = messageStore.listMessages.bind(messageStore);
    messageStore.listMessages = async (...args) => {
      listMessageCalls += 1;
      return realListMessages(...args);
    };
    await messageStore.append({
      waNumber: '27829990002',
      direction: 'out',
      source: 'bot',
      text: "Unfortunately a license is a must for vehicle finance — the only times you can use someone else's license would be for the following reasons:",
    });
    await messageStore.append({
      waNumber: '27829990002',
      direction: 'in',
      source: 'customer',
      text: 'ok thanks',
    });
    listMessageCalls = 0;
    const inboxNoScan = await fetch(`http://127.0.0.1:${port}/agent/api/chats`, {
      headers: { Authorization: 'Bearer desk-secret' },
    }).then((r) => r.json());
    assert.strictEqual(listMessageCalls, 0, 'GET /api/chats must not listMessages');
    const buried = inboxNoScan.chats.find((c) => c.waNumber === '27829990002');
    assert.ok(buried, 'chat with buried bot line is still listed');
    assert.ok(
      !buried.labels.some((l) => l.name === 'No License'),
      'inbox does not scan older transcript lines'
    );
    const threadScan = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27829990002`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.ok(listMessageCalls >= 1, 'opening a thread may scan the transcript');
    assert.ok(
      threadScan.labels.some((l) => l.name === 'No License'),
      'No License is applied when the thread is opened'
    );

    const status = await fetch(`http://127.0.0.1:${port}/agent/api/status`).then((r) =>
      r.json()
    );
    assert.ok(typeof status.chatCount === 'number');
    assert.ok(status.chatCount >= 2);
    assert.strictEqual(status.inboxList, 'reads-survive-refresh-2026-09-17');

    await messageStore.append({
      waNumber: '27648411242',
      direction: 'in',
      source: 'customer',
      text: 'from another lead',
    });
    const partial = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats?q=648411242`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.ok(
      partial.chats.find((c) => c.waNumber === '27648411242'),
      '648411242 finds stored 27648411242'
    );
    const plusSearch = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats?q=%2B27648411242`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.ok(
      plusSearch.chats.find((c) => c.waNumber === '27648411242'),
      '+27648411242 finds stored 27648411242'
    );
    const storedHit = await fetch(
      `http://127.0.0.1:${port}/agent/api/stored/648411242`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.strictEqual(storedHit.stored, true);
    assert.strictEqual(storedHit.waNumber, '27648411242');
    const storedMiss = await fetch(
      `http://127.0.0.1:${port}/agent/api/stored/599001122`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.strictEqual(storedMiss.stored, false);
    assert.ok(typeof status.transcriptAppendFailures === 'number');
    const miss = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats?q=599001122`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.strictEqual(miss.chats.length, 0);

    const emergencyList = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats?emergency=1`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    ).then((r) => r.json());
    assert.strictEqual(emergencyList.emergency, true);
    assert.ok(emergencyList.chats.find((c) => c.waNumber === '27821234567'));
    const emergencyLabeled = emergencyList.chats.find((c) => c.waNumber === '27821234567');
    assert.ok(
      emergencyLabeled.labels &&
        emergencyLabeled.labels.some((l) => l.name === 'Unqualified'),
      'emergency inbox must still attach labels so filters work'
    );
    assert.ok(
      (emergencyLabeled.labelIds || []).includes(cemented.id),
      'emergency inbox labelIds must include assigned labels'
    );

    // Inbound image download: preview stays inline; ?download=1 forces attachment.
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const inboundImg = await messageStore.append({
      waNumber: '27821234567',
      direction: 'in',
      source: 'customer',
      text: '[Image]',
      mediaKind: 'image',
      mediaMime: 'image/png',
      mediaFilename: 'payslip.png',
      mediaByteLength: tinyPng.length,
      mediaBuffer: tinyPng,
    });
    const inlineMedia = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567/messages/${inboundImg.id}/media`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    );
    assert.strictEqual(inlineMedia.status, 200);
    assert.ok(
      String(inlineMedia.headers.get('content-disposition') || '').startsWith('inline'),
      'image preview is inline'
    );
    const downloadMedia = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567/messages/${inboundImg.id}/media?download=1`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    );
    assert.strictEqual(downloadMedia.status, 200);
    assert.ok(
      String(downloadMedia.headers.get('content-disposition') || '').startsWith('attachment'),
      'download=1 forces attachment so staff can save the image'
    );
    assert.ok(
      String(downloadMedia.headers.get('content-disposition') || '').includes('payslip.png')
    );

    // Customer PDFs often keep Word/macOS en-dashes in the filename. Node rejects
    // those in Content-Disposition → 500 with bytes still stored. Must still download.
    const pdfBytes = Buffer.from('%PDF-1.4 en-dash payslip');
    const inboundDoc = await messageStore.append({
      waNumber: '27821234567',
      direction: 'in',
      source: 'customer',
      text: '[Document: Payslip – March.pdf]',
      mediaKind: 'document',
      mediaMime: 'application/pdf',
      mediaFilename: 'Payslip – March.pdf',
      mediaByteLength: pdfBytes.length,
      mediaBuffer: pdfBytes,
    });
    const docDownload = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567/messages/${inboundDoc.id}/media?download=1`,
      { headers: { Authorization: 'Bearer desk-secret' } }
    );
    const docCd = String(docDownload.headers.get('content-disposition') || '');
    const docBody = Buffer.from(await docDownload.arrayBuffer());
    assert.strictEqual(
      docDownload.status,
      200,
      'en-dash document download must not 500; cd=' + docCd
    );
    assert.ok(docCd.startsWith('attachment'), docCd);
    assert.ok(docCd.includes('filename='), docCd);
    assert.ok(
      docCd.includes("filename*=UTF-8''") || docCd.includes('Payslip'),
      'must expose a usable filename for en-dash originals: ' + docCd
    );
    assert.ok(docBody.equals(pdfBytes), 'document bytes must still be returned');

    // Paste-image media reply (mocked Graph send).
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const mediaReply = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567/reply-media`,
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          imageBase64: tinyPngBase64,
          mimeType: 'image/png',
          filename: 'dot.png',
          caption: 'Here is the stock photo',
        }),
      }
    );
    const mediaBody = await mediaReply.json();
    assert.strictEqual(mediaReply.status, 200, JSON.stringify(mediaBody));
    assert.strictEqual(mediaBody.ok, true);
    assert.strictEqual(mediaBody.message.text, 'Here is the stock photo');
    const imageSends = outbound.filter(
      (o) => o.payload && o.payload.type === 'image' && o.payload.mimeType === 'image/png'
    );
    assert.strictEqual(imageSends.length, 1);
    assert.ok(Buffer.isBuffer(imageSends[0].payload.mediaBuffer));
    assert.ok(imageSends[0].payload.mediaBuffer.length > 0);
    assert.strictEqual(imageSends[0].payload.text, 'Here is the stock photo');

    const mediaNoCaption = await fetch(
      `http://127.0.0.1:${port}/agent/api/chats/27821234567/reply-media`,
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          imageBase64: tinyPngBase64,
          mimeType: 'image/png',
        }),
      }
    ).then((r) => r.json());
    assert.strictEqual(mediaNoCaption.message.text, '[Image]');

    // eslint-disable-next-line no-console
    console.log('✓ agent desk auth, reply, media reply, shortcuts, and labels');
  } finally {
    server.close();
  }
}

async function testThreadOpenReturnsWhenLabelWriteFails() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-thread-label-'));
  const messageStore = createMessageStore(dir);
  await messageStore.append({
    waNumber: '27820008888',
    direction: 'in',
    source: 'customer',
    text: 'hello from customer',
  });
  const inner = createLabelStore(path.join(dir, 'labels.json'));
  const labelStore = {
    listLabels: (...args) => inner.listLabels(...args),
    createLabel: (...args) => inner.createLabel(...args),
    updateLabel: (...args) => inner.updateLabel(...args),
    removeLabel: (...args) => inner.removeLabel(...args),
    getChatLabelIds: (...args) => inner.getChatLabelIds(...args),
    getChatLabelsMap: (...args) => inner.getChatLabelsMap(...args),
    setChatLabels: (...args) => inner.setChatLabels(...args),
    addChatLabelByName: async () => {
      throw new Error('label write boom');
    },
    colors: inner.colors,
  };
  const sessionStore = new MemorySessionStore();
  const engine = new FsmEngine({
    sessionStore,
    leadLogger: new CapturingLogger(),
    sendMessage: async () => ({ messages: [{ id: 'wamid.out' }] }),
    notifyAgent: async () => ({ delivered: false }),
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/agent',
    createAgentRouter({
      engine,
      sessionStore,
      messageStore,
      shortcutStore: createShortcutStore(path.join(dir, 'shortcuts.json')),
      labelStore,
      chatReadStore: createChatReadStore(path.join(dir, 'chat_reads.json')),
      sendMessage: async () => ({ messages: [{ id: 'wamid.out' }] }),
    })
  );
  const { server, port } = await listen(app);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/agent/api/chats/27820008888`, {
      headers: { Authorization: 'Bearer desk-secret' },
    });
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.ok(body.messages.some((m) => m.text === 'hello from customer'));
    // eslint-disable-next-line no-console
    console.log('✓ thread open still returns messages when label write fails');
  } finally {
    server.close();
  }
}

async function testInboxSurvivesHangingLabels() {
  const prevEnrich = config.agent.inboxEnrichMs;
  config.agent.inboxEnrichMs = 80;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hang-'));
  const messageStore = createMessageStore(dir);
  await messageStore.append({
    waNumber: '27820009999',
    direction: 'in',
    source: 'customer',
    text: 'hello',
  });
  const inner = createLabelStore(path.join(dir, 'labels.json'));
  const labelStore = {
    listLabels: (...args) => inner.listLabels(...args),
    createLabel: (...args) => inner.createLabel(...args),
    updateLabel: (...args) => inner.updateLabel(...args),
    removeLabel: (...args) => inner.removeLabel(...args),
    getChatLabelIds: (...args) => inner.getChatLabelIds(...args),
    setChatLabels: (...args) => inner.setChatLabels(...args),
    addChatLabelByName: (...args) => inner.addChatLabelByName(...args),
    getChatLabelsMap: () => new Promise(() => {}),
    colors: inner.colors,
  };
  messageStore.listMessages = () => new Promise(() => {});
  const sessionStore = new MemorySessionStore();
  const engine = new FsmEngine({
    sessionStore,
    leadLogger: new CapturingLogger(),
    sendMessage: async () => ({ messages: [{ id: 'wamid.out' }] }),
    notifyAgent: async () => ({ delivered: false }),
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/agent',
    createAgentRouter({
      engine,
      sessionStore,
      messageStore,
      shortcutStore: createShortcutStore(path.join(dir, 'shortcuts.json')),
      labelStore,
      chatReadStore: createChatReadStore(path.join(dir, 'chat_reads.json')),
      sendMessage: async () => ({ messages: [{ id: 'wamid.out' }] }),
    })
  );
  const { server, port } = await listen(app);
  const started = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/agent/api/chats`, {
      headers: { Authorization: 'Bearer desk-secret' },
    });
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.ok(body.chats.find((c) => c.waNumber === '27820009999'));
    assert.ok(Date.now() - started < 2000, 'hanging labels must not block the inbox');
    // eslint-disable-next-line no-console
    console.log('✓ inbox list returns while label map and listMessages hang');
  } finally {
    config.agent.inboxEnrichMs = prevEnrich;
    server.close();
  }
}

function testContentDispositionHeaderSafeForUnicodeFilenames() {
  const ascii = buildContentDispositionHeader('quote.pdf', true);
  assert.strictEqual(ascii, 'attachment; filename="quote.pdf"');

  const accented = buildContentDispositionHeader('Résumé.pdf', false);
  assert.strictEqual(accented, 'inline; filename="Résumé.pdf"');

  const enDash = buildContentDispositionHeader('Payslip – March.pdf', true);
  assert.ok(enDash.startsWith('attachment; filename="'));
  assert.ok(
    enDash.includes("filename*=UTF-8''"),
    'en-dash names need RFC 5987 filename*: ' + enDash
  );
  assert.ok(
    enDash.includes(encodeURIComponent('Payslip – March.pdf')),
    enDash
  );

  // Must not throw when set as a real HTTP header.
  const http = require('http');
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        res.setHeader('Content-Disposition', enDash);
        res.end('ok');
      } catch (err) {
        res.statusCode = 500;
        res.end(String(err && err.message ? err.message : err));
      }
    });
    server.listen(0, () => {
      http
        .get('http://127.0.0.1:' + server.address().port, (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            server.close();
            try {
              assert.strictEqual(res.statusCode, 200, body);
              // eslint-disable-next-line no-console
              console.log('✓ Content-Disposition safe for Unicode document names');
              resolve();
            } catch (err) {
              reject(err);
            }
          });
        })
        .on('error', reject);
    });
  });
}

async function main() {
  await testContentDispositionHeaderSafeForUnicodeFilenames();
  await testMessageStoreAndApis();
  await testThreadOpenReturnsWhenLabelWriteFails();
  await testInboxSurvivesHangingLabels();
  // eslint-disable-next-line no-console
  console.log('\nagent desk tests passed.');
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
