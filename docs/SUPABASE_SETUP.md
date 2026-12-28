# Persist chat history on Supabase (free cloud Postgres)

The agent desk can store WhatsApp transcripts in **Supabase** so history survives Render redeploys. You do **not** install Postgres on your laptop.

## What to do next (project already created)

### 1. Copy the database URI from Supabase

1. Open [supabase.com/dashboard](https://supabase.com/dashboard) → your project.
2. Click the **gear** (Project Settings) → **Database**.
3. Find **Connection string** → choose **URI**.
4. Select **Session pooler** if shown (host ends in `pooler.supabase.com`, port **5432**).  
   Avoid **Transaction** pooler (port **6543**) unless Session is unavailable. The bot uses a long-lived `pg` Pool (`max: 5`); Session is the matching mode. The pooler can still drop idle clients — see Troubleshooting.
5. Copy the URI. It looks like:

   ```text
   postgresql://postgres.[ref]:[YOUR-PASSWORD]@aws-0-….pooler.supabase.com:5432/postgres
   ```

6. Replace `[YOUR-PASSWORD]` with the database password from project creation.
   - If the password has `!`, `@`, `#`, `/`, etc., URL-encode it (e.g. `!` → `%21`, `@` → `%40`).
   - Example: password `Secret!23` → `…:Secret%2123@aws-…pooler.supabase.com:5432/postgres`
   - The bot also auto-encodes on connect, but Render is more reliable if you paste the encoded URI.
   - Forgot it? Same page → **Reset database password**, then update the URI.

You do **not** create tables by hand. The bot creates them on first use:

| Table | When | Contents |
|---|---|---|
| `chat_messages` | First transcript write | Text + **inbound** image/document bytes (`media_bytes`). Staff outbound images are caption/`[Image]` text only. |
| `agent_labels` | First label-store use | Cemented catalog + staff labels |
| `agent_chat_labels` | Same | Per-number tag ids |
| `agent_desk_meta` | Labels or shortcuts first use | Seed flags so deploys do not rewrite staff edits |
| `agent_shortcuts` | First shortcut-store use | Canned replies (`/` composer). Seeded once; file import if `data/agent/shortcuts.json` exists. Live can seal a **partial** import — see Troubleshooting |
| `agent_chat_reads` | First unread/read use | Last-opened cursor + `forced_unread` (Mark unread) |
| `agent_chat_meta` | First bulk archive/delete/clear | `archived_at`, `deleted_at`, `cleared_at` per number. Transcript rows are **not** stored here |

Desk settings (labels, shortcuts, unread, chat meta) prefer Postgres **whenever `DATABASE_URL` is set**, even if `MESSAGE_STORE=file`. Bulk undo tokens stay in process memory (~10s) and are never a table.

On hosts without bulk-select, `agent_chat_meta` is unused (the table is created on first meta write). See [AGENT_DESK.md](./AGENT_DESK.md).

`PUT /api/chats/:wa/labels` on Postgres deletes then inserts **without a transaction**. A mid-replace error can empty `agent_chat_labels` for that number. Funnel auto-tags also re-apply on thread open even after staff cleared them — see [AGENT_DESK.md](./AGENT_DESK.md).

**Still file-only** (wiped on Render free): FSM sessions (`data/sessions/`), lead log (`data/logs/leads.jsonl`). Details: [AGENT_DESK.md](./AGENT_DESK.md).

### 2. Paste it into Render

In the Render dashboard → your bot **Web Service** → **Environment**:

| Variable | Value |
|----------|--------|
| `DATABASE_URL` | The full URI from step 1 |
| `MESSAGE_STORE` | `postgres` (optional — auto-selected when `DATABASE_URL` is set) |

Save → **Manual Deploy** (or wait for auto-deploy of this branch).

### 3. Confirm

1. Open `https://your-host/health` → `agentDesk.messageStore` and `agentDesk.shortcutStore` should be `"postgres"`.
2. Send a WhatsApp message (or reply from `/agent`).
3. Open `/agent` — the chat, labels, shortcuts, and unread badges should remain **after the next Render deploy**.
4. Optional: Supabase → **Table Editor** → `chat_messages` (and `agent_labels` / `agent_shortcuts` / `agent_chat_reads` / `agent_chat_meta` after you open `/agent` once and, on bulk hosts, run an archive/delete/clear).

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `/health` still says `"file"` | `DATABASE_URL` missing/empty on Render; redeploy after setting it |
| App crash / DB connection errors | Wrong password, or password not URL-encoded; try Session pooler URI |
| Render restart; `Unhandled 'error' event`; last WhatsApp replies missing | Live `getSharedPool` has no `pool.on('error')`. Supabase/the session pooler dropping an idle client (pooler restart, failover, `pg_terminate_backend`, NAT) exits Node. Webhook already returned 200, so Meta does not retry — in-flight FSM/transcript/media for that process is gone. Open PR #110 logs `[pg] idle client error (connection dropped)` and recovers on the next query. File-only hosts (`DATABASE_URL` unset) never create the Pool. |
| Desk **Release** hangs; customer already has the application link; no CRM lead after restart | Distinct from the idle-pool **crash**. `loggingSend` awaits `chat_messages` insert with **no timeout** while FSM holds the per-number lock. Graph already succeeded; `_finalizeTerminal` never writes `pendingLead`. Open PR #114 (`TRANSCRIPT_APPEND_TIMEOUT_MS`, default 15s) bounds that wait. File-only append can hang the same way. [OPERATIONS.md](./OPERATIONS.md). |
| Licence PDF / photo-as-document row in `chat_messages` has no `media_bytes` | Live `persistInboundMedia` allowlist-rejects Meta’s webhook `application/octet-stream` **before** it would insert bytes, even when Graph returned `application/pdf`. Placeholder text only. Open PR #118. Not a pooler issue. |
| Empty agent desk after deploy | Confirm you deployed the branch that includes Postgres transcript support; `/health` → `agentDesk.messageStore` is `"postgres"` |
| Labels reset to VIP / Follow-up, then to funnel names | First boot of an **unseeded** VIP catalog is supposed to swap once. If staff later delete every cemented label and recreate only VIP / Follow Up / Hot Lead / Complaint, `seedIfNeeded` still treats that as legacy and **wipes assignments**. Mixed catalogs after `labels_seeded` are left alone. |
| Shortcuts / unread badges reset after deploy | `DATABASE_URL` missing so those stores used JSON files. `/health` → `agentDesk.shortcutStore` and `/agent/api/status` → `chatReadsBackend` should be `"postgres"` |
| Some `/` shortcuts missing after first Postgres boot | Live `seedIfNeeded` stamps `shortcuts_seeded` as soon as **any** row exists, and a mid-import INSERT error is treated as `{ found: false }` (defaults reseed + seal). Remaining keys in `data/agent/shortcuts.json` will not import later. Open PR #99 imports the file before the rows-exist short-circuit and does not set the flag on a failed INSERT. |
| Inbox empty but Table Editor has rows | Inbox request timed out — desk should switch to emergency list; do not scan transcripts on `GET /api/chats` (see [AGENT_DESK.md](./AGENT_DESK.md)) |
| Chat labels emptied after one desk save | Postgres `setChatLabels` deletes then inserts with no transaction — re-tag the number. Funnel names also return on thread open even after a staff clear. A separate live UI race: Assign **Save** can `PUT` A’s draft onto a different WA if **Message a number** flipped `state.selected` — that chat’s previous tags are gone too ([AGENT_DESK.md](./AGENT_DESK.md)). |
| Soft-deleted / archived chats reappeared after a customer ping | Expected on hold-revive bulk hosts: webhook `reviveChatMetaOnInbound` clears `deleted_at` / `archived_at`. Transcript rows were never deleted. |

## Local development

```bash
# .env
DATABASE_URL=postgresql://postgres....pooler.supabase.com:5432/postgres
MESSAGE_STORE=postgres
```

Omit both to keep using local `data/transcripts/` files.
