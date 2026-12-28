# Operations runbook

Day-2 behaviour for the Melrose Cloud API bot: process layout, webhook contract, sessions, follow-ups, and failure modes. Pair with [META_SETUP.md](./META_SETUP.md) (plug-in) and [AGENT_DESK.md](./AGENT_DESK.md) (staff inbox).

## Process

```
node src/index.js
  createApp()                    src/app.js
  FollowUpScheduler.start()      30m then every 4h, max 3 (defaults)
  labelBackfill.start()          every 20s, batch 2, tick ≤1.5s (defaults)
  prepareCatalogForMessaging()   link catalog to WABA + visibility
```

Listen: `GET /health`, `GET|POST /webhook`, `GET /agent`.

| Signal | Effect |
|---|---|
| `SIGINT` / `SIGTERM` | Stop scheduler + backfill, close HTTP, exit 0 |

`NODE_ENV=production` forces webhook HMAC even if you forget `WHATSAPP_APP_SECRET` (POST then returns 503).

## Health (`GET /health`)

No secrets. Process-local counters reset on every deploy.

Useful fields:

| Path | Meaning |
|---|---|
| `ok` | Process is up |
| `build.fsm` / `build.commit` | Deploy marker + Render git SHA when present |
| `meta.canSend` / `missing` | Token + phone-number ID + copy |
| `meta.webhookUrl` | `{PUBLIC_BASE_URL\|RENDER_EXTERNAL_URL}/webhook` |
| `catalog.ok` / `productCount` | Live Meta catalog probe (`ensureVisible`) |
| `webhook.lastSendError` | Last Graph failure (code 190 = bad/expired token) |
| `webhook.postRejectedSignature` | App secret mismatch |
| `webhook.transcriptAppendFailures` | Desk transcript writes that failed (also on `/agent/api/status`) |
| `webhook.lastTranscriptAppendError` | Last append error string (process-local; resets on deploy) |
| `webhook.lastSkippedInboundType` | Last inbound type stored as a desk placeholder (`audio`, `sticker`, …) |
| `webhook.postRejectedNoSecret` | Production POST with no `WHATSAPP_APP_SECRET` (503) |
| `webhook.lastInboundFrom` | Last extracted WA, last 4 digits visible |
| `webhook.lastCatalogError` / `lastCatalogMode` | Last Graph catalog/link/visibility failure |
| `webhook.inboundHandleErrors` | FSM/media handler throws after the HTTP 200 |
| `agentDesk.messageStore` | `postgres` or `file` |
| `agentDesk.settingsStore` | Labels backend |
| `agentDesk.shortcutStore` | Shortcuts backend (`postgres` when `DATABASE_URL` is set) |
| `agentDesk.inboxList` | Deploy marker — currently `reads-survive-refresh-2026-09-17` |
| `agentDesk.emergency` | Host emergency inbox flag |

`PUBLIC_BASE_URL` wins; otherwise Render injects `RENDER_EXTERNAL_URL`. No trailing slash.

## Webhook

`GET /webhook` — Meta subscribe handshake (`hub.verify_token` must equal `WHATSAPP_VERIFY_TOKEN`). Live echoes `hub.challenge` with Express `res.status(200).send(challenge)`. A string body defaults to **`Content-Type: text/html`**. Duplicate query keys make `challenge` an array, which is also accepted.

That is reflected XSS on the bot origin when the verify token is known. `.env.example` / `src/config.js` default `WHATSAPP_VERIFY_TOKEN` to `change-me-verify-token`. Same-origin script can read desk `sessionStorage.agentToken` and `fetch('/agent/api/…')` (cookie `agent_desk` is `Path=/agent`, so it is sent on those calls). Open PR #116 (`hunt/critical-2026-12-23`) echoes only a string, sets `text/plain` + `X-Content-Type-Options: nosniff`. Test: `tests/critical-bugs.test.js`.

`POST /webhook`:

1. Verify `X-Hub-Signature-256` against **raw** JSON (`req.rawBody`). Production without `WHATSAPP_APP_SECRET` → **503**. Bad signature → **403**.
2. Respond **200 immediately**, then process. Slow FSM/Graph work must not hold Meta’s retry timer. **A 200 means Meta will not redeliver.** Local `dedupe.release` only lets *this process* handle the same wamid if it arrives again; it does not summon a Meta retry. After that 200, a hung Graph send or hung outbound transcript append still holds the **per-number session lock** (desk Release queues; see below). Inbound media download is **not** under that lock.
3. Only `object=whatsapp_business_account` entries with `messages[]` are handled.
4. Extracted types: `text` (including `context.referred_product`), `interactive` **`button_reply` / `list_reply` only**, `order` (catalog cart), `image`, `document`. Other types (`audio`, `video`, `sticker`, `location`, …) are stored as a desk placeholder (`[Audio]`, …) with `skipFsm` — they never enter the menu. `/agent/api/status` → `lastSkippedInboundType`. **`interactive.type === "product"`** (customer taps View catalog and shares one car: `product.retailer_id` + title) returns `null` from `extractInboundMessage`. After the HTTP 200 the webhook **skips** it: no desk row, no `selectedProductRetailerId`, STOCKLIST never advances. Text `referred_product` inquiries and `order` carts are already wired. Open PR #119 (`hunt/critical-2026-12-26`) extracts that product share onto the same FSM path. Test: `tests/catalog-product-list.test.js`.
5. Customer **image/document** is stored for the desk (bytes when Graph download works) and **does not** enter the menu tree. Download runs **after** the 200. On failure the desk gets `[Image]` / `[Document: …] (media unavailable)` with **no Graph `mediaId`** — the bytes are gone unless the customer resends. Live `persistInboundMedia` uses `normalizeMime(inbound.mimeType || downloaded.mimeType)`: a non-empty **webhook** MIME wins even when it is generic. Meta often sets `document.mime_type` to `application/octet-stream` (DOCX sometimes `application/zip`) while Graph download returns `application/pdf` / `image/jpeg` / OOXML. The allowlist then throws **after** bytes are in memory; the catch path stores only the placeholder. Open PR #118 (`hunt/critical-2026-12-25`) prefers an allowlisted webhook MIME, else the Graph download MIME (`resolveInboundMime` / `isAllowedInboundMime` in `src/agent/inboundMedia.js`). Test: `tests/inbound-media.test.js`.
6. Text/interactive/order call `persistDeskRow` **before** `dedupe.begin`, then `FsmEngine.handleInbound`. The append result is **not** checked: a transcript failure still runs the funnel and `commit`s, so Meta will not retry and the desk can miss the inbound line. Redelivery after a successful `commit` can append a **duplicate** desk row (the first append already happened outside the begin/commit window).
7. Skip-FSM placeholders fail-closed: if the store cannot save, the wamid is `release`d. That only helps if Meta (or another worker) delivers the wamid again — the HTTP 200 already went out.
8. On bulk-select **hold-revive** hosts, `createWebhookRouter` receives `chatMetaStore`. After a desk placeholder or FSM append, `reviveChatMetaOnInbound` clears `deleted_at` / `archived_at` for that number (media, skip-FSM, and menu paths). Soft-delete does not erase transcripts; without revive, new inbound rows land in a list/search black hole. Live without bulk has no `chatMetaStore` and skips this step.

### Dedupe (`src/webhook/inboundDedupe.js`)

Meta delivers at-least-once **until it sees 200**. Dedupe key is WhatsApp `message.id` (wamid), in-memory, 48h TTL.

| Phase | Meaning |
|---|---|
| `begin(id)` | Reserve while handling. Duplicate in-flight/done → skip |
| `commit(id)` | Success — later deliveries of this wamid skip the engine |
| `release(id)` | Local failure — this process will handle the wamid if it is delivered again |

Committing **before** `handleInbound` finishes used to drop the only copy of a message when Graph/session write threw. Do not “optimize” that back. On the live FSM path, though, `commit` still fires even when the earlier desk append failed (see step 6).

No `message.id` → process anyway (cannot dedupe). Map is per process: two Render instances can double-handle; this host is assumed single-process.

## Postgres pool (live)

`getSharedPool` (`src/agent/pg.js`) is the one Pool for transcripts, labels, shortcuts, unread, and chat meta (`max: 5`, `connectionTimeoutMillis: 15000`). File-only hosts never create it.

Live does **not** attach `pool.on('error')`. Idle clients emit `error` on the Pool when Supabase/the session pooler, a failover, `pg_terminate_backend`, or NAT drops the socket (a client sitting idle after a desk/webhook query is the usual victim). That is an EventEmitter error on a client that is **not** mid-query. A query `try/catch` does not catch it. **Without a listener Node throws `Unhandled 'error' event` and exits.**

Because `POST /webhook` already returned **200**, Meta will not retry. In-flight FSM replies, desk transcript appends, and Graph media downloads for that process are gone. Render restarts the bot; customers see a gap until the next inbound (which also will not replay the lost wamid).

Open PR #110 (`hunt/critical-2026-12-03`) logs `[pg] idle client error (connection dropped)` and lets pg-pool discard the socket. The next query opens a fresh connection. Test: `tests/pg-pool-idle-error.test.js`.

## Per-number session lock

`FsmEngine._withSessionLock` (`src/engine/fsmEngine.js`) serializes, **per WhatsApp number**:

`handleInbound` · `processFollowUp` · `takeOver` · `releaseToBot` · `flushPendingLead`

The lock is held for the whole callback, including Graph send and the desk transcript write that follows it. Other numbers are unaffected. Meta already got **200** before FSM starts.

Desk `/reply` / `/reply-media` call `takeOver` (lock), then `loggingSend` **outside** the lock — a hung staff send stalls that HTTP request, not Release. Customer **image/document** `downloadMedia` also runs after the webhook 200 **outside** the lock, so Release still works while inbound media is stuck.

### Live: unbounded Graph fetch

`src/transport/whatsapp.js` `graphPost` / `uploadMedia` / `graphGet` / `downloadMedia` / `graphPostPath` all call `fetch` with **no `AbortSignal`**. A stalled Meta socket never rejects. FSM/follow-up keep the lock until process restart. Staff **Release to bot** / **Take over** and further inbound for that WA queue forever (permanent silent hold, no working Release).

Open PR #113 (`hunt/critical-2026-12-12`) wraps those calls in `graphFetch`:

| Env | Default | Role |
|---|---|---|
| `WHATSAPP_GRAPH_TIMEOUT_MS` | `30000` | Ref’d `AbortController` deadline on every Graph `fetch` (not `AbortSignal.timeout()`, which unrefs) |

Timeout throws `WHATSAPP_GRAPH_TIMEOUT` (HTTP `504`, message `WhatsApp Graph request timed out after …ms`). The lock `finally` then runs, so queued Release/takeOver can proceed. Side effect: `notifyAgent` also uses `graphFetch`, so a hanging CRM webhook aborts after the same deadline (live notify has **no** timeout). Test: `tests/graph-timeout-session-lock.test.js`.

### Live: unbounded transcript append after Graph OK

`loggingSend` in `src/app.js` awaits `messageStore.append` **after** Graph returns OK, still under the FSM lock. A Supabase/pooler TCP blackhole never throws, so `_enterState` never reaches `_finalizeTerminal`. The customer already has the WhatsApp body (including the application link); `pendingLead` is not on disk yet. Restart drops the qualification lead. Release/takeOver/inbound stay queued.

Open PR #114 (`hunt/critical-2026-12-13`) races the append against a timer:

| Env | Default | Role |
|---|---|---|
| `TRANSCRIPT_APPEND_TIMEOUT_MS` | `15000` | Hard wait on outbound desk append inside `loggingSend` |

Timeout throws `TRANSCRIPT_APPEND_TIMEOUT`. The existing `loggingSend` `try/catch` records `webhook.transcriptAppendFailures` and still returns Graph OK, so `_finalizeTerminal` can persist `pendingLead`. Late append success/failure is swallowed so it cannot become an unhandled rejection. Test: `tests/transcript-append-timeout-session-lock.test.js`.

PR #114 also writes `pendingLead` **before** `_applyDeskLabel`. Live still labels first: a hung `labelStore.addChatLabelByName` (Postgres) delays the durable lead even though Graph already delivered the terminal body. After #114 the lead is on disk during that hang; **desk-label IO itself is still unbounded** and still holds the lock.

## Sessions (`src/session/store.js`)

Default `SESSION_STORE=file` under `data/sessions/{wa}.json`. Atomic write (temp + rename). TTL `SESSION_TTL_MS` (24h).

**Not expired** while `pendingLead` or `pendingTerminalOutbound` is set — those are the only durable copies of a CRM row / undelivered application-link send. `agentTakenOver` is **not** TTL-exempt: after 24h (or a Render free disk wipe) the hold is gone and the bot will talk again until staff Take over.

**Live `listAll` / `get` purge race.** `FileSessionStore.listAll` and `get` `await this.delete()` after reading an expired snapshot. That yield lets a concurrent webhook restart rewrite the same WA (fresh GREETING / mid-funnel `updatedAt`), then the stale unlink deletes the new file. Follow-up, label-backfill, and desk inbox enrichment all call `listAll` while webhooks run. Symptom: customer messages after 24h, greeting or a qualify step lands, then the next inbound is treated as `status=new` again (menu repeats; CRM path can double-log). `hunt/critical-2026-12-15` keeps the purge synchronous and re-reads on-disk expiry before unlink (`_deleteSyncIfExpired`). No open PR as of 2026-12-28. Test: `tests/session-listall-ttl-race.test.js`.

`SESSION_STORE=redis` exists in code but `ioredis` is not a package.json dependency. Production on Render is the file store (ephemeral unless you attach a disk).

Status values: `new` → `active` → `soft_closed` | `quiet`. `agentTakenOver` is a separate flag.

| Situation | Bot behaviour |
|---|---|
| First inbound ever | Always **greeting** (free text never skips to off-menu on a brand-new session) |
| `agentTakenOver` | Ignore inbound except retry of `pendingTerminalOutbound`. No `hi` restart |
| `quiet` without takeover | `hi`/`hello`/`restart`/`start` reopen; else a quiet notice |
| `soft_closed` | Qualify Me / specials / opt-out taps honoured; other free text → off-menu recovery |
| Off-menu recovery | Buttons: Human-Handover / Main-Menu. A **second** unmatched free-text (`_handleInvalid` while already on this menu) is silent `HUMAN_HANDOVER` + `agentTakenOver`. |
| Desk bulk **Delete** | `FsmEngine.clearAgentHold` drops `agentTakenOver` **without** resume/restart. Required so a hidden thread cannot leave the customer in silent hold after the ~10s undo window. The bot will talk again on the next inbound unless staff Take over. Live without bulk never calls this. |

Terminal Graph failures persist `pendingTerminalOutbound`. The scheduler retries even if the customer never messages again (they already answered the last question).

`pendingLead` is written **before** `logLead`. On live it is still written **after** `_applyDeskLabel` and **after** `loggingSend` returns — a hung Graph fetch or hung transcript append never reaches this persist. If CRM write fails, the next inbound or scheduler tick flushes it. `lastLoggedLeadKey` prevents a double CRM row after restart **only when that marker actually lands on disk**. If every `sessionStore.set` that would persist the marker fails, live `FileLeadLogger` still double-appends on the next process (see Leads).

## Follow-ups

`FollowUpScheduler` polls `sessionStore.listAll()` every `FOLLOW_UP_POLL_MS`. A nudge is due only when **all** of these hold (`nextFollowUpDueAt`):

- `status=active` (not `new` / `soft_closed` / `quiet`)
- not `agentTakenOver`, not `followUpsExhausted`
- `currentState` is a **non-terminal** menu and `lastBotMessageAt` is set
- first nudge: `lastBotMessageAt + FOLLOW_UP_FIRST_MS`; later: `(lastFollowUpAt || lastBotMessageAt) + FOLLOW_UP_INTERVAL_MS`

| Env | Default | Role |
|---|---|---|
| `FOLLOW_UP_ENABLED` | `true` | Master switch |
| `FOLLOW_UP_FIRST_MS` | 30 min | First nudge |
| `FOLLOW_UP_INTERVAL_MS` | 4 h | Later nudges |
| `FOLLOW_UP_MAX` | 3 | Cap (`followUpsExhausted` after this many sends) |
| `FOLLOW_UP_POLL_MS` | 60 s | Scheduler tick |
| `FOLLOW_UP_INCLUDE_PROMPT` | `true` | Re-attach the current question + continue prompt |
| `FOLLOW_UP_NOTIFY_ON_EXHAUSTED` | `false` | After the last nudge, POST `type=follow_up_exhausted` to the agent notify webhook |

The follow-up **slot is persisted before Graph send**. Graph failure rolls the count / `lastFollowUpAt` / exhausted flag back so the next tick retries. Graph success with a later session-write failure cannot double-nudge — the slot already landed. Copy keys: `follow_up_first` then `follow_up_repeat`, plus `help_footer`. Interactive buttons from the current state are re-attached when `buildInteractiveFromState` can.

Each tick also flushes `pendingLead` and retries `pendingTerminalOutbound`. One session’s throw does not abort the rest of the tick. Overlapping ticks return `{ skipped: true, reason: 'overlap' }`.

## Agent notify webhook

Optional CRM/Slack ping when a customer needs a human. Implementation: `notifyAgent` in `src/transport/whatsapp.js`. The bot does **not** WhatsApp the handover number; it only POSTs JSON.

| Env | Role |
|---|---|
| `AGENT_NOTIFY_WEBHOOK_URL` | POST JSON here. Empty → log `[agent-notify]` only (`delivered: false`, `reason: no_webhook`) |
| `AGENT_HANDOVER_NUMBER` | Copied onto the body as `agentHandoverNumber` (informational) |

**Handover** fires from `_finalizeTerminal` after `pendingLead` is on disk, only when `state.notifyAgent` is true:

| State | `exitReason` | Also set |
|---|---|---|
| `LICENSE_NO_HANDOVER` | `no_license` | `quiet` + `agentTakenOver` |
| `CREDIT_BAD_HANDOVER` | `credit_bad` | `quiet` + `agentTakenOver` |
| `CONSENT_NO_HANDOVER` | `declined_self_serve` | `quiet` + `agentTakenOver` |
| `HUMAN_HANDOVER` | `human_requested` | `quiet` + `agentTakenOver` |

Not notified: `END_CHAT_*` (unqualified / not ready) and `SEND_LINK` (self-serve form). Desk **Take over** / reply also skip this webhook — they are silent.

```json
{
  "type": "handover",
  "exitReason": "human_requested",
  "waNumber": "2782XXXXXXXX",
  "path": ["GREETING", "EMPLOYED_INCOME_CHECK"],
  "interruptedFrom": "CREDIT_CHECK",
  "agentHandoverNumber": null,
  "timestamp": "2026-11-16T16:00:00.000Z"
}
```

**Follow-up exhausted** (only if `FOLLOW_UP_NOTIFY_ON_EXHAUSTED=true`) after the last successful nudge:

```json
{
  "type": "follow_up_exhausted",
  "waNumber": "2782XXXXXXXX",
  "path": ["GREETING", "LICENSE_CHECK"],
  "currentState": "LICENSE_CHECK",
  "followUpCount": 3,
  "timestamp": "2026-11-16T16:00:00.000Z"
}
```

Constraints (live `51127ee`):

- No HMAC, no auth header, no `fetch` timeout.
- Non-2xx and network errors return `{ delivered: false }` and are **not retried**. There is no `pendingAgentNotify` on this deploy branch (that retry lives on unmerged `main` PR #17).
- A hanging receiver holds the **per-number** session lock until Node aborts the fetch. Meta already got 200; later inbound / follow-up / desk Release for that WA waits. Other numbers continue.
- Open PR #113 routes this POST through `graphFetch`, so a hung CRM aborts after `WHATSAPP_GRAPH_TIMEOUT_MS` (default 30s) instead of bricking Release. Still no HMAC / retry.
- Every event is `console.log('[agent-notify]', …)` even when the URL is unset.

## Label backfill

Background funnel tags (`src/agent/labelBackfill.js`). Never runs on `GET /api/chats`. Off when `AGENT_DESK_EMERGENCY=true` or `AGENT_DESK_LABEL_BACKFILL=false`.

| Env | Default | Role |
|---|---|---|
| `AGENT_DESK_LABEL_BACKFILL` | `true` | Master switch (also forced off in emergency) |
| `AGENT_DESK_LABEL_BACKFILL_MS` | `20000` | Tick interval |
| `AGENT_DESK_LABEL_BACKFILL_BATCH` | `2` | Max chats labelled per tick |
| `AGENT_DESK_LABEL_BACKFILL_TICK_MS` | `1500` | CPU/IO budget per tick |

Each tick labels sessions that already have inferred funnel tags, then walks `messageStore.listWaNumbers` (cursor, in-process `done` set). Same `syncInferredDeskLabels` as thread open — staff-cleared funnel names come back. See [AGENT_DESK.md](./AGENT_DESK.md).

## FSM pitfalls (do not “fix” without tests)

| Symptom | Actual rule |
|---|---|
| First “hello” showed off-menu | Must go to greeting when `status=new` / no `currentState` |
| Soft-closed “ok” / “yes” restarted stocklist qualify | Those words are stocklist fallbacks; they must not fire unless the session is actually on `STOCKLIST_CAROUSEL` |
| Staff reply, then bot menu | `takeOver({ silent: true })` on desk send; `releaseToBot` is the only resume |
| Taken-over chat talks again after a quiet day | File sessions TTL 24h and Render disk wipes clear `agentTakenOver` — Take over again |
| Staff bulk-deleted a taken-over chat; customer silent forever | `delete` must call `clearAgentHold` and keep `GET /api/chats/:wa` at 200. Without that, `deleted_at` hides every list, thread GET 404s, and leftover `agentTakenOver` ignores inbound after the ~10s undo. Hold-revive also undeletes/unarchives on the next customer message. |
| “help” / “hi” inside a normal sentence handed over or reopened | Live `matchesKeywordList`: punctuation is stripped (`Hello!` → `hello`), then single-word `HELP_INTENT_KEYWORDS` / `REOPEN_KEYWORDS` are whole-word-in-sentence (`please help me` matches). Multi-word phrases still use substring `includes`. |
| Soft-closed “when can I start the paperwork?” restarted greeting | Live reopen words (`restart,start,hello,hi`) match as a whole word **anywhere** in the message, so `start` inside that sentence calls `_restart()` → `GREETING` and can double-log a CRM lead if they qualify again. The exact-reopen change passes `{ exactSingleWord: true }` on every `reopenKeywords` check: exact messages still reopen (`hi`, `Hello!`, `restart`); in-sentence uses go to off-menu / quiet notice. Help keywords stay whole-word-in-sentence on live. |
| “can I opt outside …” handed over | Multi-word keywords still use substring `includes` (`opt out` matches inside `opt outside` / `adopt outlet`). Taps are safe; free-text that merely contains the phrase is not. |
| Free-text `Yes!` / `Good!` went to Human-Handover | `matchOption` compares exact `normalizeInput` strings and **keeps punctuation**. Button taps still work. Typed `Yes!` / `yes.` / `Good!` miss `Yes` / `Good`, hit off-menu, then silent hold. Open PR #121 also folds punctuation for option matching. |
| Typed `yes please` / `good thanks` / `yes, thank you` | Same exact matcher. Trailing politeness is **not** on `optionLabels`. First miss → `OFF_MENU_RECOVERY`; a natural second try (bare `yes`/`good`) still misses OFF_MENU labels → `HUMAN_HANDOVER` + quiet `agentTakenOver`. At `FINAL_CONSENT` this also skips `SEND_LINK`. Open PR #121 (`hunt/critical-2026-12-28`) accepts a label as a whole-phrase prefix when the remainder is only a closed trailing-politeness set (`please` / `thanks` / `thank you` / …) and rejects false prefixes (`yesterday`, `yes later`). Test: `tests/option-trailing-politeness.test.js`. |
| Typed `ok` / `sure` / `yeah` / `yep` at Yes/Good steps | Same exact-label matcher. `EMPLOYED_INCOME_CHECK` / `LICENSE_CHECK` / `FINAL_CONSENT` yes lists are `yes`/`y`/`1` (plus send-it variants on consent). `CREDIT_CHECK` good is `good`/`great`/`excellent`/`1`. Spoken acks miss, enter off-menu, then silent hold — no application link, extra `human_requested` lead. |
| Two free-text `yes` skipped licence (CRM still lists `LICENSE_CHECK`) | Shared labels `yes`/`y`/`1` on consecutive Melrose gates. `handleInbound` always resolves against the **current** state. Dedupe is per `message.id`, so a Meta batch / double-send with different wamids advances `EMPLOYED_INCOME_CHECK` → `LICENSE_CHECK` then matches `license_yes` without a licence answer. Customer can finish `SEND_LINK` as `qualified_self_serve`. Live does not extract Meta `message.timestamp`. Open PR #117 (`hunt/critical-2026-12-24`) ignores free-text / title matches that predate `lastBotMessageAt` (1s slack) or are not newer than `lastInboundTimestampMs`; valid interactive `replyId` still wins; stale inbound re-prompts without burning `invalidAttempts`. Test: `tests/critical-bugs.test.js`. |
| STOCKLIST “I like the Polo” / “the Golf” silent-held | `stocklist_body` / `stocklist_link_body` invite free-text car interest. Live `STOCKLIST_CAROUSEL` only advances on `productRetailerId` or exact `any_car` labels (`continue` / `ok` / `yes` / `check if i qualify` / …). Unmatched free-text → `_handleInvalid` → `OFF_MENU_RECOVERY` → second miss `HUMAN_HANDOVER`. Open PR #120 (`hunt/critical-2026-12-27`) treats non-empty free-text with no `replyId` as `any_car` while `catalogProductList` and `options.any_car` are set. Test: `tests/catalog-product-list.test.js`. |
| Tapped a car in View catalog; desk has no row; funnel stuck on STOCKLIST | Live extract requires `button_reply` / `list_reply`. Meta product-share is `interactive.type=product`. Webhook already 200. PR #119. |
| Greeting typed `3` opted out | Greeting is two buttons now, but `optionLabels.opt_out` still includes leftover numeral `3`. Typed `3` is Human-Handover + quiet hold. Taps are safe. |
| Typed `1` on Human-Handover / Main-Menu | `OFF_MENU_RECOVERY` and `QUALIFY_CONSENT_NO` map free-text `1` to **human_handover** (same digit as Yes on qualify menus). After a Yes/No typo, repeating `1` silent-holds. |
| Off-menu `no` / `thanks` / `I'm done` silent-held | Decline/closing phrases are **not** on `main_menu` labels. First unmatched text opens recovery; a second miss (`no thanks`, repeating `thanks`, …) calls `_routeToHuman` immediately. |
| Release after a false handover re-traps | Second-miss `_routeToHuman(session, state.id)` overwrites `interruptedFrom` with `OFF_MENU_RECOVERY`. That menu is `type: choice`, so `_isResumableStateId` treats it as a valid Release target. Next free-text hands over again. |
| Release re-asked employment after Main-Menu | `_handleInvalid` sets `interruptedFrom`. `_enterState` only writes that field when `fromInterrupt` is passed — Main-Menu → GREETING (and later funnel steps) never clear it. Desk takeOver/`_rememberResumePoint` prefer the stale bookmark. |
| Mid-funnel catalog tap / order went to hold | `productRetailerId` is applied **only** when `state.catalogProductList` is true (`STOCKLIST_CAROUSEL`). On employment/license/credit/soft_closed it is invalid input → off-menu → silent hold. The car id is dropped. |
| Graph sent a reply but desk lost the bubble | `loggingSend` in `src/app.js` swallows `messageStore.append` errors. `/agent` `/reply` and `/reply-media` still return `ok: true` after Graph OK. Check `webhook.transcriptAppendFailures`. Distinct from an **append hang** (next rows): a throw is recorded; a hang never returns. |
| Release / Take over never returns; that number stays silent | Live Graph `fetch` has no deadline. FSM/follow-up hold `_withSessionLock` for the whole send. Inbound and desk Release queue forever until process restart. Other chats are fine. PR #113 (`WHATSAPP_GRAPH_TIMEOUT_MS`, default 30s). |
| Application link arrived; no CRM lead after a restart; Release stuck | Graph OK, then `loggingSend` awaits an unbounded Postgres append under the lock. `_finalizeTerminal` never runs, so `pendingLead` is not on disk. PR #114 (`TRANSCRIPT_APPEND_TIMEOUT_MS`, default 15s) bounds the wait and still returns Graph OK so the lead can persist. |
| Qualify finished on WhatsApp; lead missing until labels unstick | Live `_finalizeTerminal` calls `_applyDeskLabel` **before** writing `pendingLead`. A hung label upsert delays the durable lead. PR #114 persists the lead first; label IO still has no timeout and still holds the lock. |
| Process died; last WhatsApp replies vanished | Live Postgres Pool has no `error` listener. An idle pooler drop exits Node **after** the webhook 200 — Meta will not retry, Render restarts empty. Check Render logs for `Unhandled 'error' event` / idle client. PR #110 logs and recovers. File-only hosts are not on this path. |
| Customer photo / licence PDF became `(media unavailable)` forever | Graph download runs after the webhook 200. One 502/timeout writes a text placeholder, drops the Graph media id, and Meta will not retry. **Also** when Meta labels the webhook MIME `application/octet-stream` / `application/zip`: live prefers that MIME, allowlist throws, catch stores the same placeholder even though Graph returned PDF/JPEG. Ask the customer to resend, or merge PR #118. |
| Greeting / qualify step vanished after a 24h-idle customer came back | Follow-up or inbox `listAll` TTL-purged the file **after** the restart inbound had already rewritten it (`await delete` yield). `hunt/critical-2026-12-15`. |
| Webhook verify in a browser ran script / stole desk login | Live `GET /webhook` `res.send(challenge)` is HTML. Do not leave `WHATSAPP_VERIFY_TOKEN` at `change-me-verify-token`. PR #116. |
| Desk 500 on a payslip / bank-statement download | Bytes are stored. Live `Content-Disposition` uses the raw filename; Node rejects U+2013/U+2014 (Word/macOS en/em dash). Thread image preview uses the same route. PR #111 rewrites the header (Latin-1 `filename=` + RFC 5987 `filename*`). |
| Funnel moved but desk missed the inbound line | FSM path appends, then `begin`/`handleInbound`/`commit`, and ignores append failure. Check `webhook.transcriptAppendFailures`. |
| Duplicate inbound bubbles for one tap | FSM appends **before** `dedupe.begin`. Meta redelivery after `commit` skips the engine but can append again. |
| Application link sent twice | `joinTextAndLink` skips the URL if copy already contains it |
| Desk tagged App-Link sent; no form URL on WhatsApp | FSM `FINAL_CONSENT` is exact-label. Live desk `isYesSendAnswer` uses `includes('send it')`, so `don't send it` stamps the label without `SEND_LINK`. [AGENT_DESK.md](./AGENT_DESK.md) |
| Duplicate CRM lead after restart | `pendingLead` + `lastLoggedLeadKey` skip a second `logLead` **when the marker write succeeded**. If **both** marker writes fail (`_persistLoggedLeadAndClearPending` and `_bestEffortPersistLeadLogMarker`), disk keeps `pendingLead` with `lastLoggedLeadKey: null`. In-process `_loggedLeadKeys` is gone after deploy. Live `FileLeadLogger.logLead` always `appendFileSync`s — same fingerprint, second jsonl row. `.env.example` launch default is `LEAD_LOGGER=file`. Open PR #104 indexes existing jsonl fingerprints (`wa\|exitReason\|path\|timestamp`, same as `FsmEngine._leadKey`) and skips. Console logger is unchanged. TTL must still not purge queued leads. |
| CRM/Slack never saw a handover | `AGENT_NOTIFY_WEBHOOK_URL` empty (console only), receiver non-2xx (no retry), or the exit was `END_CHAT_*` / `SEND_LINK` / desk takeover (those do not notify). Check Render logs for `[agent-notify]`. |
| One number stuck after a handover ping | Notify `fetch` has no timeout and holds that WA’s session lock (including desk Release). Other chats are fine. Point the URL at a fast receiver or leave it unset. PR #113 aborts it with the Graph deadline. |
| Interactive tap does nothing | Stale button ids from an older prompt are rejected; webhook must subscribe to **messages** |
| See our cars missing | Greeting `interactiveOptions` is Qualify Me + I saw a special only. Stocklist state still exists for leftover buttons / later re-enable |

Menu tree: `src/fsm/states.js`. Copy: `src/content/copy.js`. Engine: `src/engine/fsmEngine.js`. Tests: `npm test` (`tests/run.js`). Bulk-select / hold-revive / exact-reopen suites ship with those PRs (`tests/agent-bulk-actions.test.js`, `tests/soft-delete-hold-revive.test.js`, `tests/reopen-keyword-exact.test.js`). File-logger restart upsert: `tests/pending-lead-restart-idempotency.test.js` on PR #104. Desk switch races: `tests/desk-unread.test.js` / `tests/agent-desk.test.js` on PRs #100 / #102 / #103 / #106 / #107 (`testDeskUiDisarmsComposerAfterEmergencySend`, `testDeskUiPinsAssignLabelsDestinationWa`). Idle pool survival: `tests/pg-pool-idle-error.test.js` on PR #110. En-dash media download: `tests/agent-desk.test.js` (`testContentDispositionHeaderSafeForUnicodeFilenames`) on PR #111. Graph fetch deadline: `tests/graph-timeout-session-lock.test.js` on PR #113. Transcript append deadline + pendingLead-before-label: `tests/transcript-append-timeout-session-lock.test.js` on PR #114. Verify-challenge `text/plain`: `tests/critical-bugs.test.js` on PR #116. Stale free-text yes vs `lastBotMessageAt`: same file on PR #117. Octet-stream inbound MIME: `tests/inbound-media.test.js` on PR #118. Product-share extract + STOCKLIST free-text `any_car`: `tests/catalog-product-list.test.js` on PRs #119 / #120. Trailing politeness: `tests/option-trailing-politeness.test.js` on PR #121. `listAll` TTL race: `tests/session-listall-ttl-race.test.js` on `hunt/critical-2026-12-15`.

## Catalog

Boot calls `prepareCatalogForMessaging()` (link catalog to WABA, commerce visibility). **See our cars** (when shown) sends a live Meta `product_list`.

`src/config.js` and `.env.example` ship Melrose defaults (`WHATSAPP_WABA_ID=1777270766733626`, `WHATSAPP_CATALOG_ID=1067415159340072`). Override both before pointing this process at another WABA — `prepareCatalogForMessaging` / `check:catalog` will otherwise link or list the Melrose catalog.

A product inquiry / cart `order` stores `selectedProductRetailerId` and advances to `EMPLOYED_INCOME_CHECK` **only while the session is on `STOCKLIST_CAROUSEL`** (`catalogProductList: true`). The same inbound on any other active step, or after `soft_closed`, is treated as unmatched text (off-menu, then silent hold). Greeting still hides See our cars; leftover stocklist buttons and catalog messages can still arrive.

Live does **not** extract Meta’s single-product share (`interactive.type=product`). That payload never reaches `handleInbound` (PR #119). Free-text car names also never become `any_car` on live (PR #120), even though stocklist copy asks the customer to message about a car.

`STOCK_LINK` is fallback only when the catalog is empty or Graph product_list fails. Confirm with `npm run check:catalog` and `/health` → `catalog`.

## Leads

`LEAD_LOGGER=file` → `data/logs/leads.jsonl` (also ephemeral on Render free). `.env.example` sets `file` for launch; `src/config.js` falls back to `console` if the env var is unset. Console/json alternatives exist. Qualification still depends on session `pendingLead` until flush succeeds.

Fingerprint (`FsmEngine._leadKey`): `waNumber|exitReason|pathJoinedBy>|timestamp`. Terminal persist writes `pendingLead` **before** `logLead`, then:

1. `_logLeadOnce` — skip if in-memory `_loggedLeadKeys` or `session.lastLoggedLeadKey` already has the key; otherwise call `leadLogger.logLead`.
2. `_persistLoggedLeadAndClearPending` — write `lastLoggedLeadKey` while `pendingLead` is still set, then clear it.
3. On failure, `_bestEffortPersistLeadLogMarker` tries once more to leave the marker on disk.

| Disk after a crash | Next process / `flushPendingLead` |
|---|---|
| `pendingLead` set, `lastLoggedLeadKey` = fingerprint | Skip `logLead`, clear the queue. Covered on live. |
| `pendingLead` set, `lastLoggedLeadKey` null, same process | In-memory `_loggedLeadKeys` still skips. |
| `pendingLead` set, `lastLoggedLeadKey` null, **new process** | Live `FileLeadLogger` appends a second jsonl row for the same qualification. Staff/CRM see a duplicate lead. PR #104 upserts by fingerprint (lazy-index existing lines). |

`ConsoleLeadLogger` has no disk index — duplicates only show up as extra `[lead]` lines, which is why the gap matters on the file backend used for launch.

## Local commands

```bash
cp .env.example .env
npm install
npm test
npm start
npm run check:meta
npm run check:catalog
npm run send:test -- --to 2782XXXXXXXX --template hello_world
npm run send:test -- --to 2782XXXXXXXX --text "Hello"
```

`--text` only works inside the 24h customer-care window. `--template` works before they message you (needs an approved template). Node 18+ (Docker uses 20-slim). Dockerfile copies `src/`, `data/`, `public/` — not `docs/`.
