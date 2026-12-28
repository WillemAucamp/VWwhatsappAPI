# VWwhatsappAPI — VW Melrose WhatsApp bot

Single-tenant **WhatsApp Cloud API** bot for VW Melrose (**Coexistence**: Business App + API on the same number).

Script and branching menu match **VW Melrose WhatsApp Bot Flow** (interactive reply buttons / lists).

Start here:

1. **Plug into Meta:** [docs/META_SETUP.md](docs/META_SETUP.md)
2. **Customer copy:** `src/content/copy.js` (Melrose script verbatim)
3. **Menu tree + button ids:** `src/fsm/states.js`
4. **Staff inbox:** [docs/AGENT_DESK.md](docs/AGENT_DESK.md)
5. **Webhook / sessions / follow-ups / handover notify:** [docs/OPERATIONS.md](docs/OPERATIONS.md)

## Flow (Melrose)

```
greeting
  → Qualify Me → employed_income_check
  → I saw a special → Payment Holiday / Lower Interest Rate / Discount
       → (brief description) → employed_income_check
  → (type Opt-Out) → human_handover

employed_income_check → Yes → license_check | No → end_chat (not ready)
license_check → Yes → credit_check | No → human_handover
credit_check → Good → final_consent | Bad → human_handover
final_consent → Yes, send it → send_link | Not right now → human_handover
```

Greeting uses **2 reply buttons** for now (See our cars temporarily hidden). Opt-Out stays text-matchable.

## Run

```bash
cp .env.example .env
# fill Meta values + APPLICATION_LINK / WHATSAPP_CATALOG_ID — see docs/META_SETUP.md
npm install
npm test
npm start
```

```bash
npm run check:meta
npm run check:catalog
npm run send:test -- --to 2782XXXXXXXX --template hello_world
```

`STOCK_LINK` is only a fallback if the catalog is empty or product_list send fails.

## Agent desk

Staff browser inbox (Cloud API chats, no Coexistence required). Full runbook: [docs/AGENT_DESK.md](docs/AGENT_DESK.md).

1. Set on Render: `AGENT_DESK_PASSWORD=…` (and `AGENT_DESK_ENABLED=true`)
2. Open `https://your-host/agent`
3. Sign in → pick a chat → **Take over** / reply / **Release to bot**
4. Optional CRM ping on human handover: `AGENT_NOTIFY_WEBHOOK_URL` (see [OPERATIONS.md](docs/OPERATIONS.md))

Desk replies and **Take over** are **silent**: the bot sends no handover copy and stays quiet until **Release to bot** (customer `hi` does not resume the menu).

On hosts with bulk-select (`GET /agent/api/chats` → `inbox: bulk-multiselect-2026-09-18`), right-click a chat → **Select** to mark read/unread, add/remove a label, archive, clear history, or soft-delete. Archive/delete/clear/remove-label offer a **~10s Undo** toast (tokens are process-local). Soft-delete hides the row; it does not erase `chat_messages`. See [AGENT_DESK.md](docs/AGENT_DESK.md).

### Shortcuts (type `/`)

Create canned replies under **⋮ → Manage shortcuts**. In the composer, type `/` then a shortcut name (e.g. `/greeting`). Newlines are kept. When `DATABASE_URL` is set they live in Postgres (`agent_shortcuts`, seeded once) and survive Render redeploys. Without it they stay in `data/agent/shortcuts.json` and are wiped on free-tier disk reset. A mid-import crash on first Postgres boot can stamp `shortcuts_seeded` over a partial catalog — remaining staff rows never import.

### Labels

Cemented funnel tags (Pre-approved, Validated, App-Link sent, No License, Bad Credit, Unqualified) plus any staff extras. **⋮ → Manage labels**, then **Labels** on a thread. Chips above the inbox filter the list.

When `DATABASE_URL` is set, the catalog and per-chat tags live in Postgres (survive deploys). Funnel labels are inferred on thread open (and the 5s open-thread poll) and by a **background** backfill — never by scanning every transcript on `GET /api/chats`. Clearing a funnel auto-tag does not stick: the next open/poll puts it back.

### Where chats are stored

| Data | Path / backend | Survive Render free redeploy? |
|---|---|---|
| Message transcripts + inbound media bytes | `data/transcripts/` **or Postgres** `chat_messages` when `DATABASE_URL` is set | Yes, if Postgres (staff-sent images stay caption/`[Image]` text) |
| Labels | `data/agent/labels.json` **or Postgres** `agent_labels` / `agent_chat_labels` | Yes, if Postgres |
| Shortcuts | `data/agent/shortcuts.json` **or Postgres** `agent_shortcuts` | Yes, if Postgres |
| Unread / read cursors | `data/agent/chat_reads.json` **or Postgres** `agent_chat_reads` | Yes, if Postgres |
| Archive / soft-delete / clear cursors | `data/agent/chat_meta.json` **or Postgres** `agent_chat_meta` (bulk-select hosts) | Yes, if Postgres |
| Bot sessions | `data/sessions/` | No (24h TTL besides queued leads) |
| Lead log | `data/logs/leads.jsonl` | No |

**Keep chat history, labels, shortcuts, unread badges, and bulk archive/delete/clear flags:** [docs/SUPABASE_SETUP.md](docs/SUPABASE_SETUP.md) — set `DATABASE_URL` on Render.

Number search accepts `064…` / `64…` / `27…`. If the inbox hangs, the UI falls back to an **emergency list** (labels and read/unread badges still load; session pills may all look like `bot`).

`AGENT_NOTIFY_WEBHOOK_URL` POSTs JSON on license/credit/consent/human handover only (not unqualified or Send-link); live does not retry a failed ping. Live Graph `fetch` and outbound transcript `append` have **no deadline** while FSM holds the per-number session lock — a hung Meta socket or hung Postgres write bricks **Release / Take over / inbound** for that WA until restart (PRs #113 / #114). With `DATABASE_URL` set, an idle Supabase pooler drop has **no** `pool.on('error')` listener — Node exits after the webhook 200 and Meta does not retry (PR #110). `GET /webhook` echoes `hub.challenge` via Express `res.send` as **HTML** — a known verify token (including the config default `change-me-verify-token`) is reflected XSS on the bot origin and can steal desk `sessionStorage.agentToken` (PR #116). Customer image/document download runs **after** the webhook 200 — a Graph blip becomes a permanent `(media unavailable)` placeholder. Live also prefers the webhook MIME when present: Meta’s `application/octet-stream` (PDF/photo-as-document) fails the allowlist **after** Graph already returned `application/pdf` / `image/jpeg`, so staff lose the bytes (PR #118). Desk `GET .../media` **500**s on stored filenames with en/em dashes (`Payslip – March.pdf`) even though the bytes are on disk (PR #111). Catalog **product share** (`interactive.type=product`) is not extracted — webhook 200 then skip, no desk row, STOCKLIST never advances (PR #119). Copy on STOCKLIST invites “message us about the one you like”; free-text car names are unmatched and second-miss silent-hold (PR #120). Free-text matching is exact: `Yes!` / `yes please` / `good thanks` / `ok` / `sure` / greeting `3` / off-menu `1` do not follow the tap path and can silent-hold (PR #121). Two free-text `yes` in one Meta batch while on employment skip `LICENSE_CHECK` because both gates share `yes`/`y`/`1` (PR #117). Follow-up `listAll` can unlink a just-restarted post-TTL session (`hunt/critical-2026-12-15`). Staff-cleared funnel labels come back on thread open. Live desk `isYesSendAnswer` also substring-matches `send it`, so a decline like `don't send it` is still auto-tagged **App-Link sent**. Switching chats mid-send or before the thread GET returns can retarget Graph / silent-hold at the new WA while the bubbles still show the old customer. **Message a number** (green +) is the same class of race, often longer because it awaits `loadChats` first; dismissing the modal does not cancel the 20s `/reply`. Assign-labels **Save** re-reads `state.selected`, so an in-flight emergency send can `PUT` another chat's draft onto the messaged WA (full replace). First Postgres shortcut import can seal a partial catalog. `LEAD_LOGGER=file` can double-append a jsonl row after a restart if `lastLoggedLeadKey` never lands. See [OPERATIONS.md](docs/OPERATIONS.md) and [AGENT_DESK.md](docs/AGENT_DESK.md).

### If the menu never arrives / Send says 401

`GET /health` → `webhook.lastSendError` with **code 190** means `WHATSAPP_TOKEN` is expired or wrong. Paste a fresh token (prefer a permanent **system user** token) into Render env and redeploy. Also keep `WHATSAPP_APP_SECRET` matched to the same Meta app (signature rejects drop inbound messages).
