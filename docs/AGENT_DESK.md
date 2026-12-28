# Agent desk (staff inbox)

Browser inbox at `/agent` for Cloud API chats. Independent of WhatsApp Business Coexistence: staff do not need the phone app to reply.

This page covers architecture, staff usage, APIs, storage, and the inbox pitfalls that recently changed.

## Intent

- Show every stored WhatsApp number so staff can search, label, and reply.
- Keep the **bot quiet** while a human is in the thread (`Take over` or any desk reply).
- Survive Render disk wipes for **transcripts, labels, shortcuts, unread badges, and bulk archive/delete/clear flags** when `DATABASE_URL` is set.
- Keep `GET /api/chats` cheap. Scanning every transcript on the inbox request used to time out and made the list look empty.
- On bulk-select hosts, hide/archive/clear threads via `agent_chat_meta` without deleting transcript rows.

## Enable

| Env | Purpose |
|---|---|
| `AGENT_DESK_ENABLED` | Default `true`. Set `false` to disable the UI/API. |
| `AGENT_DESK_PASSWORD` | Required. Login cookie + `Authorization: Bearer`. |
| `DATABASE_URL` | Supabase/Postgres — transcripts, labels, shortcuts, unread, chat meta. See [SUPABASE_SETUP.md](./SUPABASE_SETUP.md). |
| `AGENT_CHAT_META_PATH` | Bulk-select hosts only. File backend for archive/delete/clear flags (default `./data/agent/chat_meta.json`). Ignored when `DATABASE_URL` is set. |
| `AGENT_DESK_EMERGENCY` | Host-wide skip of **session** enrichment on the inbox list (labels + read cursors still load). |
| `AGENT_DESK_INBOX_LIST_MS` | Inbox `listChats` timeout (default `8000`). |
| `AGENT_DESK_INBOX_ENRICH_MS` | Label / session map timeout (default `1500`). Read cursors wait `max(enrich×2, 6000)` so badges survive refresh. |
| `AGENT_DESK_LABEL_BACKFILL` | Background funnel tags. Default on; off when emergency is on. |
| `AGENT_DESK_LABEL_BACKFILL_MS` | Tick interval (default `20000`). |
| `AGENT_DESK_LABEL_BACKFILL_BATCH` | Max chats labelled per tick (default `2`). |
| `AGENT_DESK_LABEL_BACKFILL_TICK_MS` | Per-tick time budget (default `1500`). |
| `AGENT_DESK_SEND_READ_RECEIPTS` | Opt-in. When `true`, opening a chat sends the customer a WhatsApp read receipt (blue ticks). Default off. |

Open `https://your-host/agent`, sign in, pick a chat. Login sets cookie `agent_desk` to the **password itself** (not a random session token): `Path=/agent`, `HttpOnly`, `SameSite=Lax`, `Max-Age=86400` (24h), `Secure` when `NODE_ENV=production`. The UI also stores the same password in **`sessionStorage.agentToken`** (origin-wide). Bearer auth is the same password. After 24h, sign in again.

Live `GET /webhook` reflects `hub.challenge` as HTML (PR #116). Same-origin script can read `sessionStorage.agentToken` and call `/agent/api/…` (the cookie is sent on `Path=/agent`). Rotate `WHATSAPP_VERIFY_TOKEN` off the config default and treat a leaked desk password as compromised until staff sign out / the cookie expires.

Docker images **must** include `public/` (`COPY public ./public` in the Dockerfile). If `/agent` says the UI file is missing, the image was built without that copy — redeploy.

## Architecture

```
Browser  /agent
   │  cookie / Bearer password
   ▼
src/agent/routes.js
   ├── messageStore   transcripts (file JSONL or Postgres chat_messages)
   ├── labelStore     catalog + per-chat tags (file or Postgres)
   ├── shortcutStore  canned replies (file or Postgres agent_shortcuts)
   ├── chatReadStore  last-opened / mark-unread (file or Postgres agent_chat_reads)
   ├── chatMetaStore  archive / soft-delete / clear (file or Postgres agent_chat_meta)
   ├── undoTokenStore process-local ~10s undo for delete/archive/clear/remove_label
   ├── sessionStore   FSM status, agentTakenOver (file sessions/)
   └── FsmEngine.takeOver / releaseToBot / clearAgentHold
```

`GET /health` → `agentDesk` reports `enabled`, `messageStore` (`postgres` vs `file`), `settingsStore` (labels), `shortcutStore`, `inboxList` (`reads-survive-refresh-2026-09-17`), `imageDownload`, and `emergency`. Health does **not** flip when bulk-select ships; detect it on `GET /api/chats` → `inbox: bulk-multiselect-2026-09-18` (live without bulk still returns `reads-survive-refresh-2026-09-17`).

`resolveDeskSettingsBackend` in `src/agent/pg.js`: labels, shortcuts, unread, and **chat meta** **prefer Postgres whenever `DATABASE_URL` is set**, even if `MESSAGE_STORE=file`. The shared Pool (`getSharedPool`, `max: 5`) has **no** `error` listener on live — an idle pooler drop exits the process (see [OPERATIONS.md](./OPERATIONS.md); PR #110).

## Staff workflow

1. **Inbox** — newest last message first. Pills: `bot` / `agent` / `quiet` / `soft_closed`. Missing sessions are **bot**, never the string `unknown`. Times: today `HH:MM`, yesterday `Yesterday HH:MM`, older `11 Sep, HH:MM` (year if not this year).
2. **Search** — type 4+ digits. `064…`, `64…`, `2764…`, and `+27…` match the same SA mobile. A number lookup is global: Unread / Agent / label chips do not hide the hit. Soft-deleted rows are still omitted (archived too, unless `?archived=1`).
3. **Open a chat** — the UI `POST`s `/api/chats/:wa/read` with `{ force: true, at }`. `GET` of the transcript does **not** mark read (the 5s poll must not undo Mark unread). Funnel labels may be inferred from this thread once.
4. **Take over** — silent. No WhatsApp notice. Bot menus and no-reply follow-ups stop until **Release to bot**.
5. **Reply** (text, paste image, or attach images) — also silent-takeover, then Graph send. Caption optional on images. WhatsApp delivers the image; the desk transcript stores caption/`[Image]` only (no outbound bytes after refresh). Pin the destination WA **before** any `await` — live `sendReply` re-reads `state.selected` inside the multi-image loop.
6. **Release to bot** — resumes the in-progress choice step when possible; otherwise greeting. Customer `hi` / `hello` does **not** restart a taken-over thread. Takeover/Release also re-read `state.selected` at click time; wait for the thread chrome to match the highlighted row before sending. Both wait on the **per-number session lock**. If FSM/follow-up is stuck in an unbounded Graph `fetch` or desk `append`, **Release never returns** for that WA until the process restarts (PRs #113 / #114). Staff `/reply` Graph I/O itself runs **after** `takeOver` and does not hold that lock.
7. **Mark unread** — keeps the last-opened cursor and sets `forcedUnread` so the badge is at least `1` (not the whole history). Badge stays until staff click the thread again (`force` on `/read`).
8. **Green +** — start / message a number even if it is not in the inbox yet (24h customer-service window still applies). After Send, live sets `state.selected` to that WA **before** chrome updates and **before** `loadChats` returns. Do not type, Takeover, Release, or **Save** labels until the title shows the number you just messaged. Closing the modal does **not** abort a `/reply` that already left the browser (20s timeout).
9. **Multi-select** (only when `GET /api/chats` → `inbox: bulk-multiselect-2026-09-18`) — right-click / long-press a row → **Select**. Header shows count + **All**. Actions run on the selected numbers (`src/agent/bulkActions.js`).

### Multi-select bulk actions

Right-click a selected row for the action menu. Confirm dialogs for archive / clear / delete. The delete copy says the action cannot be undone; the API still returns a ~10s `undoToken` and the toast has **Undo**.

| Action | Effect | Undo (~10s)? |
|---|---|---|
| Mark as Read | `chatReads.markRead` now, clears `forcedUnread` | No |
| Mark as Unread | `chatReads.markUnread` (same as single-thread Mark unread) | No |
| Add Label… | Appends `payload.labelId` if missing. 404 if the label id is unknown | No |
| Remove Label… | Drops that id; snapshot of prior ids is stored on the undo token | Yes |
| Archive | Sets `archived_at`. Hidden from the default inbox. `GET /api/chats?archived=1` still lists them — the UI has **no** Archived filter | Yes |
| Clear Chat | Sets `cleared_at`. Inbox preview blanks when `lastAt <= clearedAt`. Thread GET drops those rows. **`chat_messages` are not deleted** | Yes |
| Delete Chat | Sets `deleted_at`. Hidden from **every** list including number search. Transcript rows stay | Yes |

**Undo** (`POST /api/chats/undo` `{ undoToken }`): process-local `undoTokenStore` (crypto token, default TTL 10s, not in Postgres). Deploy / second instance / waiting >10s → **410**. Mark read/unread and add-label never mint a token.

Constraints:

- `chatIds` are WhatsApp numbers (digits), not UUIDs. Duplicates are dropped.
- Acting on a number that already has `deleted_at` → **404** `Chat was deleted`.
- Soft-delete is **not** a recycle bin. After the undo window, the only supported way back is a **customer inbound** that calls `reviveChatMetaOnInbound` (clears `deleted_at` / `archived_at`) — wired on the hold-revive stack together with bulk-select.
- Bulk **Delete** must call `FsmEngine.clearAgentHold` (drop `agentTakenOver` without resume). Leaving the hold set after the thread vanishes from the inbox leaves the customer in silent hold with no staff Release path.
- Thread `GET /api/chats/:wa` must stay **200** for a soft-deleted number (deep link / green +). Returning 404 plus a leftover hold is the orphan. Inbox list still omits the row.
- Postgres `agent_chat_meta` upserts **one number at a time** (no multi-row transaction). File backend writes the whole JSON under one lock.

### Shortcuts (`/`)

**⋮ → Manage shortcuts**. In the composer type `/greeting` (no leading slash in the stored key). Newlines are preserved. On boot, old single-line shortcuts that used section emojis are auto-repaired.

When `DATABASE_URL` is set, shortcuts live in Postgres `agent_shortcuts`. First boot seeds defaults **once** (`agent_desk_meta.shortcuts_seeded`), or imports `data/agent/shortcuts.json` if that file exists — staff deletes are not reseeded on deploy. Without `DATABASE_URL`, they stay in `data/agent/shortcuts.json` and a Render free redeploy **wipes** them.

**Live first-boot import is not crash-safe.** `seedIfNeeded` short-circuits as soon as **any** `agent_shortcuts` row exists and then stamps `shortcuts_seeded`. `importFromFileIfPresent` also wraps the INSERT loop in `try/catch` and returns `{ found: false }` on a mid-loop blip, which reseeds stamped defaults **and** seals the flag. A crash after the first INSERT (or a unique-key skip that still leaves later rows unimported) permanently drops the rest of the staff catalog — later boots will not finish the file import. Open PR #99 (`hunt/critical-2026-10-27`) imports the file **before** the rows-exist short-circuit, lets non-unique INSERT failures propagate so the flag is not set, and treats `23505` as “already there”.

### Labels

Cemented catalog (seeded once). After `labels_seeded`, staff **renames, extra colours, and mixed catalogs** are left alone. Do **not** delete every cemented name and replace the whole catalog with only `VIP` / `Follow Up` / `Hot Lead` / `Complaint` — `isLegacyBuiltinCatalog` still runs on file read and Postgres `seedIfNeeded`, and that shape is treated as the pre-seed VIP catalog: labels and **all chat assignments are wiped**, then the funnel names are re-inserted.

| Name | Typical funnel meaning |
|---|---|
| Pre-approved | Staff tag |
| Validated | Staff tag |
| App-Link sent | Customer got the application URL |
| No License | License = No |
| Bad Credit | Credit = Bad |
| Unqualified | Not employed / income under threshold |

Staff can add colours (including yellow `#ca8a04`). Filter chips sit above the inbox.

**Auto-tag** is additive, but **not suppressible** on live: `GET /api/chats/:wa` → `syncChat` → `addChatLabelByName` re-applies Unqualified / No License / Bad Credit / App-Link sent from the session path and bot copy even after staff `PUT` cleared them. That GET runs on thread open **and** on the 5s selected-thread poll. Background `labelBackfill` does the same. Staff extras stay; staff-removed funnel tags come back.

**App-Link sent is a substring match on live, not the FSM allowlist.** `isYesSendAnswer` (`src/agent/deskAutoLabels.js`) treats folded customer text as consent-yes when it `includes('send it')` / `includes('yes send it')` (plus exact `yes` / `y` / `1` / `send`). FSM `FINAL_CONSENT` `matchOption` is **exact** against `optionTitles.consent_yes` (`Yes, send it`) and `optionLabels.consent_yes` (`yes`, `send it`, `send it now`, …). So `don't send it`, `do not send it`, `never send it`, `send it later`, `please send it` never enter `SEND_LINK`, but desk `syncChat` still stamps **App-Link sent**. Staff then treat the lead as self-serve-complete while the customer sits in off-menu recovery (or a later false handover) with no application URL. Open PR #101 (`hunt/critical-2026-10-29`) folds exact matches against those FSM labels only.

Empty inbox scans are remembered in-process so a chat with no funnel copy is not re-scanned every poll.

**Postgres replace is not transactional.** `setChatLabels` (`PUT /api/chats/:wa/labels`) `DELETE`s every `agent_chat_labels` row for that number, then `INSERT`s one-by-one with no `BEGIN`/`COMMIT`. An INSERT failure or crash mid-loop leaves the chat with **zero** labels — the previous assignments are gone. The file backend writes the full JSON under one lock, so it does not have this gap.

**Assign Save re-reads `state.selected`.** Opening **Labels** copies `threadLabelIds` into `assignDraft` but does not pin the destination WA. Live `saveAssignLabelsBtn` then `PUT`s that draft to whoever `state.selected` is at click time (full replace). An in-flight **Message a number** can still complete after you dismissed its modal and flip selection while Assign is open for the previous chat — Save writes A's draft onto B and wipes B's tags. Emergency success also does not close an already-open Assign modal. Open PR #107 (`hunt/critical-2026-11-04`) pins `assignForWa` at open, Save PUTs that WA, and closes Assign labels before emergency selects the new number.

## Chat switch races (live)

Two entry paths flip `state.selected` **before** thread chrome updates. Inbox list loads already use `chatsLoadSeq`; **thread loads do not**. Live `public/agent/index.html` has no `prepareThreadChromeForSwitch`.

1. **Inbox row click** — `state.selected = next`, then `await markChatRead` + `await loadThread`.
2. **Message a number** (green + FAB, ⋮ menu, or search empty-state) — `POST /api/chats/:wa/reply` with `timeoutMs: 20000`, then `closeEmergencyModal()`, `state.selected = wa`, then `await loadChats()` + `markChatRead` + `loadThread`. The extra `loadChats()` makes this window longer than a row click. `closeEmergencyModal` only hides the dialog; it does **not** abort a request that already left the browser, and success still selects that WA.

Title, transcript, composer, Takeover, Release, and an open **Assign labels** modal stay on the previous chat until the GET returns. `doTakeover` / `doRelease` / `sendReply` / `saveAssignLabelsBtn` all re-read `state.selected`.

| Live bug | What happens | Open fix |
|---|---|---|
| Chrome lag (row click) | Click B while viewing A. Enter / Send / Takeover / Release in that window hit **B** while staff still see **A** (wrong-customer WhatsApp + unintended silent hold/release). | PR #103 — `prepareThreadChromeForSwitch`: disable compose/actions, clear draft, show loading chrome for B **before** any await; pin destination WA; refuse send while the composer is disarmed |
| Chrome lag (Message a number) | After Send in the emergency modal, `state.selected` is the typed WA while A’s title, draft, and transcript stay painted across `loadChats`+`markRead`+`loadThread`. Enter / Send / Takeover / Release hit the **emergency number**. Distinct from row-click: PR #103’s head still leaves this path bare. | PR #106 — same `prepareThreadChromeForSwitch` immediately after selecting the emergency WA; abort if selection moves during `loadChats` / `markChatRead` |
| Stale `loadThread` | Open A, quickly switch to B (or A’s 5s poll finishes after B is selected). Last GET `/api/chats/:wa` to arrive paints title + bubbles. Staff see A’s transcript; replies still target B. | PR #102 — `threadLoadSeq` plus ignore when `state.selected` moved on |
| Multi-image mid-batch | Chat A open → attach 2+ images → Send → click B while `/reply-media` is still looping. Live rebuilds the URL from `state.selected` **each iteration**. Remaining images (and each send’s silent `takeOver`) go to B. A stays held from the first send. Chat clicks are allowed while `state.sending` is true (`clearPendingImages` only clears the UI array, not the in-flight snapshot). | PR #100 — `const wa = state.selected` before any await; ignore chat switches while a send is in flight |
| Assign-labels Save retarget | Chat A open → Message a number to B (await up to 20s) → dismiss the modal → open **Labels** on A → reply succeeds (`selected = B`) → Save. Live PUTs `assignDraft` to `state.selected` (full replace). B’s labels are wiped/replaced with A’s draft; A’s modal is what got written. Emergency success does not close an already-open Assign modal. Distinct from #100/#102/#103/#106 (send / composer / loadThread). | PR #107 — pin `assignForWa` when opening Assign labels; Save PUTs that WA; close Assign labels before emergency selects the new number |

Do not “fix” only one of these: #100 pins the send loop, #102 stops the wrong transcript paint, #103 / #106 disarm the composer on **both** selection flips, #107 pins Assign-labels outside those disarms. All five are still live on `51127ee`.

## Inbox performance and emergency mode

`GET /api/chats` lists latest-message rows only. It must **not** call `listMessages` per chat.

If labels/sessions hang past `AGENT_DESK_INBOX_ENRICH_MS`, the list still returns. Read cursors wait longer (`max(enrich×2, 6000ms)`) and, on timeout, reuse the last in-process map — an empty map is what re-badged every chat after refresh. If `listChats` hangs past `AGENT_DESK_INBOX_LIST_MS`, the UI retries with `?emergency=1`.

**Emergency list** (`?emergency=1` or `AGENT_DESK_EMERGENCY=true`):

- Skips **session** enrichment (pills may all look like `bot`).
- **Still attaches labels** so filter chips work.
- **Still loads read cursors** so Unread badges stay cleared across refresh.
- Stops label backfill so the inbox keeps the DB pool.

Toggle **Emergency inbox** in the desk menu to pin this mode in `localStorage`.

## Unread (desk-only)

Unread is **not** WhatsApp’s tick. It is a last-opened cursor plus an optional forced-unread flag. The inbox **list** poll does not mark chats read. The **open** thread POSTs `/read` without `force` every 5s so new inbound stays cleared — unless `forcedUnread`.

| Action | Effect |
|---|---|
| Staff click a thread | `POST /api/chats/:wa/read` `{ force: true, at }` — cursor = `max(at, latest stored message)`, clears `forcedUnread` |
| Background poll `/read` without `force` | Intended to leave a Mark-unread chat alone (`skipped: forced_unread`). The skip is **not atomic**: the route checks `isForcedUnread`, then later calls `markRead`, which always writes `forced_unread = FALSE`. A Mark unread that lands between those steps is wiped and the cursor can jump. |
| Mark unread | Cursor **kept**; `forcedUnread=true` so the badge is at least `1` (not a rewind of history) |
| Customer last message after cursor | Badge ≥ 1 |
| Never opened (no cursor) | Floor of 1 if last row is not staff (`applyUnreadFloor`). Once a cursor exists, trust the count — do not re-compare `lastAt > lastReadAt` (that re-badged chats after refresh on timestamp skew) |

When `DATABASE_URL` is set, rows live in `agent_chat_reads` and survive redeploys. File backend: `data/agent/chat_reads.json`.

Customer-visible blue ticks are **off** unless `AGENT_DESK_SEND_READ_RECEIPTS=true`. Then open sends Graph `read` for the latest inbound `wamid`. A receipt failure never fails the desk open.

## Media

| Direction | Limits | Notes |
|---|---|---|
| Staff → customer image | JPEG/PNG/WebP, ≤16MB | Graph inline cap is 5MB; larger files upload as media then send by id. Multiple paste/attach allowed. JSON body limit 24MB. Transcript is caption/`[Image]` only — bytes are not stored. Live posts `/reply-media` sequentially and re-reads `state.selected` each time — do not switch chats mid-batch (see Chat switch races). |
| Customer → desk image | JPEG/PNG/WebP, ≤16MB | Bytes stored when Graph download works **and** the chosen MIME is allowlisted; **FSM skipped**. Download failure → `(media unavailable)` after the webhook 200. |
| Customer → desk document | PDF/Office/text, ≤20MB | Same: desk only, no FSM. |

Failed Graph download still leaves a `[Image]` / `[Document: …] (media unavailable)` placeholder when the store is up. Download runs **after** the webhook 200, the Graph media id is **not** kept on the failure row, and Meta will not redeliver — license scans / quotes / car pics in that placeholder are gone unless the customer resends.

**Live also drops bytes when the webhook MIME is generic.** `persistInboundMedia` (`src/routes/webhook.js`) does `normalizeMime(inbound.mimeType || downloaded.mimeType)`. Meta Cloud API often sets `document.mime_type` to `application/octet-stream` (sometimes `application/zip` for DOCX) while the Graph download `mime_type` is `application/pdf` / `image/jpeg` / OOXML. `assertInboundMedia` then throws; the catch path writes the same `(media unavailable)` placeholder with **no** `mediaBuffer` / `media_bytes`. Open PR #118 prefers an allowlisted webhook MIME, else the Graph download MIME. Distinct from PR #88 (download failure) and PR #111 (header 500 **after** bytes are stored).

**Staff → customer images** (`POST /reply-media`, paste/attach): Graph send can succeed while `loggingSend` in `src/app.js` appends **caption or `[Image]` only** (no `mediaBuffer`). After refresh, `hasMedia` is false and `GET .../media` has nothing. Customer **inbound** bytes are stored; agent-sent bytes are not.

Inbound types the menu does not handle (`audio`, `video`, `sticker`, `location`, `contacts`, `reaction`, `button`, `system`, …) still get a **desk placeholder** (`[Audio]`, `[Video]`, …) with `skipFsm`. They do **not** enter the menu tree.

A catalog **product share** (`type: interactive`, `interactive.type: product`) is not a placeholder and not a menu tap on live: `extractInboundMessage` returns `null`, so there is **no desk row at all** (PR #119). Staff see a customer who “sent nothing” while WhatsApp on the phone shows the car card.

Serve bytes: `GET /agent/api/chats/:wa/messages/:id/media` (auth required) — this is the **inbound** store. Images default `Content-Disposition: inline`; `?download=1` (or `?disposition=attachment`) forces a save-as. Non-images always attach. Thread image `<img src>` and the 📎 download link both hit this route. Postgres stores inbound bytes in `chat_messages.media_bytes` so they survive disk wipes. File backend writes `data/media/`.

**Live 500 on Unicode filenames.** The route sets `Content-Disposition` to the stored name. Node `res.setHeader` only accepts Latin-1 ByteString values. Inbound `sanitizeFilename` (`src/agent/inboundMedia.js`) strips `/\\?%*:|"<>` but **keeps** Word/macOS en/em dashes (`Payslip – March.pdf`, `Bank Statement — June.pdf`). `setHeader` throws → **500** (`Invalid character in header content ["Content-Disposition"]`) even though the PDF/bytes are on disk. Accented Latin-1 (`Résumé.pdf`) is fine; anything `> 0xff` is not. The same throw breaks **image preview** when the stored image name has those code points. Open PR #111 (`hunt/critical-2026-12-04`) uses a Latin-1 `filename=` fallback plus RFC 5987 `filename*=UTF-8''…`. Bytes are unchanged. Test: `tests/agent-desk.test.js`.

## HTTP API (all under `/agent`)

Auth: cookie `agent_desk` (set on `POST /api/login`; value is the password, `Max-Age` 24h, `Path=/agent`) or `Authorization: Bearer <password>`. Timing-safe compare. Production cookie is `Secure`.

| Method | Path | Notes |
|---|---|---|
| GET | `/` | UI |
| GET | `/api/status` | No auth. Chat count, last Graph error, emergency flag, `transcriptAppendFailures`, `unreadCountMode`. |
| POST | `/api/login` | `{ password }` |
| POST | `/api/logout` | Clears the `agent_desk` cookie |
| GET | `/api/stored/:wa` | Whether that number already has transcript rows (green + new-chat UI) |
| GET | `/api/chats` | `?q=` / `?search=` (≥4 digits filters). `?emergency=1`. Bulk hosts: `?archived=1` includes archived rows; response `inbox` is `bulk-multiselect-2026-09-18`. Soft-deleted rows never listed |
| GET | `/api/chats/:wa` | Transcript + session; does **not** mark read; may infer labels. On hold-revive bulk hosts this stays 200 even when `deleted_at` is set (messages still honour `cleared_at`) |
| POST | `/api/chats/bulk-action` | `{ action, chatIds, payload }`. Actions: `mark_read`, `mark_unread`, `add_label`, `remove_label`, `archive`, `delete`, `clear`. `payload.labelId` required for label actions. Returns `updatedCount` + optional `undoToken` |
| POST | `/api/chats/undo` | `{ undoToken }` — 410 if missing, expired (~10s), or already consumed |
| POST | `/api/chats/:wa/read` | `{ force, at }` — staff open. Without `force`, skips forced-unread chats |
| POST | `/api/chats/:wa/unread` | Manual unread (`forcedUnread`, cursor kept) |
| POST | `/api/chats/:wa/reply` | Text; silent takeover. Graph success still returns `ok: true` if the desk append failed |
| POST | `/api/chats/:wa/reply-media` | `{ imageBase64, mimeType, caption }` — Graph send; transcript is text-only; same `ok: true` after append failure |
| POST | `/api/chats/:wa/takeover` | Silent. Waits on `_withSessionLock` for that WA |
| POST | `/api/chats/:wa/release` | Resume FSM. Same lock — hung Graph/append on live bricks this request |
| GET | `/api/chats/:wa/messages/:id/media` | Bytes. `?download=1` → attachment. Live 500 if the stored filename is outside Latin-1 (PR #111) |
| PUT | `/api/chats/:wa/labels` | `{ labelIds }` — full replace. Postgres DELETE then INSERT, no transaction. Live Assign **Save** takes `:wa` from `state.selected` at click time (PR #107 pins `assignForWa`) |
| CRUD | `/api/shortcuts`, `/api/labels` | |

`:wa` is digits-only (non-digits stripped).

## Storage map

| Data | Backend when `DATABASE_URL` set | Wiped on Render free redeploy? |
|---|---|---|
| Transcripts + **inbound** media bytes | Postgres `chat_messages` (`media_bytes`) | No (staff outbound images are text-only — see Media) |
| Label catalog + chat tags | Postgres `agent_labels`, `agent_chat_labels` | No |
| Shortcuts | Postgres `agent_shortcuts` (seed once) | No |
| Unread / read cursors | Postgres `agent_chat_reads` | No |
| Archive / soft-delete / clear flags | Postgres `agent_chat_meta` (`archived_at`, `deleted_at`, `cleared_at`) | No (table created on first meta use; bulk-select hosts only) |
| Bulk undo tokens | In-process `undoTokenStore` (~10s TTL) | **Yes** (never persisted) |
| Bot sessions (`agentTakenOver`, step) | File `data/sessions/` | **Yes** (TTL 24h anyway; `agentTakenOver` is **not** TTL-exempt) |

Do not set `MESSAGE_STORE=file` on a host that has `DATABASE_URL` unless you intend local transcripts. Labels, shortcuts, unread, and chat meta still prefer Postgres whenever `DATABASE_URL` is set (`resolveDeskSettingsBackend`).

## Troubleshooting

| Symptom | Check |
|---|---|
| `/agent` 503 / login fails | `AGENT_DESK_PASSWORD` set; `AGENT_DESK_ENABLED` not `false` |
| Blank UI / “UI missing from server image” | Dockerfile `COPY public ./public`; redeploy |
| Empty inbox, `/health` `chatCount` > 0 | Inbox timed out — emergency list should auto-enable; or labels/sessions hung |
| Empty inbox, `messageStore: "file"` | Ephemeral disk; set `DATABASE_URL` |
| Search says not stored | Need ≥4 digits; try last 9 digits or `27…` form. Hits bypass Unread/Agent filters |
| Labels vanish after deploy | `DATABASE_URL` missing so labels used `data/agent/labels.json` |
| Labels snapped back to Pre-approved / App-Link sent | Catalog was **only** VIP / Follow Up / Hot Lead / Complaint after seed — that still triggers the legacy wipe. Keep at least one non-legacy name, or do not rebuild the whole catalog from those four. |
| Staff removed Unqualified / App-Link sent, it came back | Expected on live: thread open and label backfill re-apply funnel names. There is no per-chat suppress list. |
| Chat tagged App-Link sent but customer never got the form | Live `isYesSendAnswer` substring-matches `send it`. `don't send it` / `send it later` still stamp the label; FSM did not send the URL. Check the transcript for `SEND_LINK` copy (`click on the link below`) vs only the consent prompt. PR #101 uses exact FSM labels. |
| Custom shortcuts vanished after first Postgres boot | Partial file→Postgres import then `shortcuts_seeded`. Remaining keys will not import on later boots. Compare `data/agent/shortcuts.json` to `agent_shortcuts`. PR #99 finishes the import before sealing. |
| Chat lost every label after one failed save | Postgres `setChatLabels` deleted first. Check `agent_chat_labels` for that `wa_number`; re-tag the thread. |
| Mark unread cleared itself a few seconds later | Inbox poll `POST /read` without `force` can win the race against `/unread` (check-then-write). Click the thread, then Mark unread again. |
| Desk showed a sent bubble that vanished after refresh | Graph delivered; `loggingSend` swallowed the transcript append. `/reply` still returned `ok: true`. Check `webhook.transcriptAppendFailures` / `/agent/api/status`. |
| Release / Take over spinner never finishes for one number | Live FSM holds `_withSessionLock` across unbounded Graph `fetch` and unbounded `messageStore.append`. That WA’s inbound + Release queue until restart. Other chats work. PR #113 (`WHATSAPP_GRAPH_TIMEOUT_MS` 30s) / PR #114 (`TRANSCRIPT_APPEND_TIMEOUT_MS` 15s). [OPERATIONS.md](./OPERATIONS.md). |
| Customer got the application link; desk/CRM has no qualify lead; Release hung | Graph OK, then Postgres append hung under the lock so `_finalizeTerminal` never wrote `pendingLead`. Distinct from swallowed append errors (bubble vanishes, Release still works). PR #114. |
| Shortcuts reset after deploy | Same — need `agentDesk.shortcutStore: "postgres"`. If Postgres already has a **partial** catalog plus `shortcuts_seeded`, that is the first-boot seal, not a missing `DATABASE_URL`. |
| Unread badges come back after refresh | Need Postgres `agent_chat_reads`; emergency list must still load reads (`inboxList` = `reads-survive-refresh-2026-09-17`). Do not skip cursors in emergency |
| Reply 401 / Graph `#190` | `GET /health` → `webhook.lastSendError`; refresh `WHATSAPP_TOKEN` |
| Bot keeps talking after staff reply | Session file lost (redeploy / 24h TTL) so `agentTakenOver` was cleared — Take over again |
| Customer came back after a quiet day; greeting replayed then the next message started over again | Live `FileSessionStore.listAll`/`get` `await delete()` a TTL-expired file after a concurrent restart already rewrote it. Follow-up/inbox ticks race webhooks. `hunt/critical-2026-12-15`. [OPERATIONS.md](./OPERATIONS.md). |
| Customer image / licence PDF is `(media unavailable)` though they sent it | Graph download failed after the webhook 200, **or** live preferred Meta’s `application/octet-stream` webhook MIME over Graph `application/pdf` / `image/jpeg` (PR #118). Ask them to resend. Bytes were never stored (unlike the en-dash 500 below). |
| Customer tapped a car in View catalog; thread has no bubble; bot still on stocklist | Live drops `interactive.type=product` after 200 (PR #119). Ask them to send “check if I qualify” / tap that button, or merge #119 / #120 (free-text car names also silent-hold on live). |
| Desk password stolen after someone opened `/webhook?hub.challenge=` | Live verify handshake is HTML XSS. Cookie + `sessionStorage.agentToken` are the password. Rotate `AGENT_DESK_PASSWORD` and `WHATSAPP_VERIFY_TOKEN`. PR #116. |
| Download / preview 500 for a stored PDF or photo | Filename has an en/em dash (or other non-Latin-1). Bytes are in `chat_messages.media_bytes` / `data/media`. Live header throw; PR #111 rewrites `Content-Disposition`. Ask the customer to resend under an ASCII name only if you cannot merge #111. |
| Inbox / webhook went dark; Render restarted | Live Postgres Pool has no `error` listener. Idle Supabase pooler drop exits Node after webhook 200 — lost in-flight FSM/media, Meta will not retry. [OPERATIONS.md](./OPERATIONS.md). PR #110. |
| Staff-sent image missing after refresh | Expected on live: `loggingSend` stores `[Image]`/caption only. WhatsApp still delivered it; the desk of record did not keep bytes. |
| Reply / image went to the wrong number after clicking another chat | Live `sendReply` re-reads `state.selected` inside the `/reply-media` loop; chat clicks are allowed while `state.sending`. Wait for Send to finish before switching. PR #100 pins `wa`; PR #103 also disarms compose. |
| Reply / Takeover / Release hit the number you just messaged from **+** while still looking at the old chat | Emergency success sets `state.selected` then awaits `loadChats` (often slower than a row click). Composer stays armed on the previous transcript. Wait until the title is `+<that number>`. Closing the modal does not cancel the 20s `/reply`. PR #106 disarms immediately and aborts if selection moves. |
| Title/bubbles show customer A, selected row is B | `loadThread` has no `threadLoadSeq` (inbox list does). Last GET wins. Do not Send / Takeover / Release until the title matches the highlighted row. PR #102 ignores stale responses. |
| Sent / Takeover / Release hit B while still looking at A | Click sets `state.selected` before chrome updates. Composer stays armed. PR #103 clears draft and disables actions until the new thread loads. Message-a-number has the same gap on a different entry path (PR #106). |
| Assign labels Save tagged the wrong chat / wiped B’s labels | Save uses live `state.selected`. If **Message a number** completed (even after you closed its modal) while Assign was open for A, B gets A’s draft as a full replace (`PUT /labels`). Re-tag B; A may still have its previous tags. PR #107 pins `assignForWa` and closes Assign on emergency select. |
| Customer blue ticks on open | Only if `AGENT_DESK_SEND_READ_RECEIPTS=true` |
| Inbox looks slow / empty on Render | Confirm `inboxList` health marker `reads-survive-refresh-2026-09-17`; do not add per-chat transcript scans back onto `GET /api/chats` |
| No Select / bulk menu on a chat | Host is pre-bulk. `GET /api/chats` → `inbox` should be `bulk-multiselect-2026-09-18`. Live without that PR still returns `reads-survive-refresh-2026-09-17` |
| Archived chat vanished and Undo expired | Default inbox omits `archived_at`. UI has no Archived view. `GET /api/chats?archived=1`, or wait for the customer to message (hold-revive unarchives) |
| Deleted chat gone; customer stuck with no bot and no staff thread | Soft-delete without `clearAgentHold` left `agentTakenOver` set and GET-thread 404. After undo TTL there is no recycle bin. Hold-revive: delete clears the hold, GET-thread stays 200, inbound undeletes. Ask the customer to send anything, or Take over via green + if the number is known |
| Undo toast says expired / 410 | Tokens live ~10s in this process only. Redeploy, a second instance, or waiting kills them. Delete/archive/clear already committed |
| Clear Chat emptied the thread; messages “deleted” | `cleared_at` filter only. Rows remain in `chat_messages` / JSONL. Undo restores the previous `cleared_at` (usually `null`) |
| Bulk add/remove label 404 | Unknown `labelId`, or one of the `chatIds` is already soft-deleted |
