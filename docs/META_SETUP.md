# Plug this bot into your Meta WhatsApp account

Goal: the Cloud API bot answers the **same number** already on WhatsApp Business (**Coexistence**), using **interactive reply buttons** for the menu tree.

You need a **public https URL** for `/webhook`. Meta cannot call `localhost`.

## 0. Coexistence already done?

If the Business App number is already connected to Cloud API (Coexistence):

1. Skip section 2.
2. Jump to **§1** (copy IDs/token) → **§3** (run bot) → **§4** (webhook) → smoke tests.

Keep the WhatsApp Business app installed on the handset.

## 1. Values from Meta Developer

Open [Meta for Developers](https://developers.facebook.com/) → your app → **WhatsApp → API Setup**.

| `.env` key | Where it is |
|---|---|
| `WHATSAPP_TOKEN` | Temporary access token (testing) or a **system-user** token that never expires (production) |
| `WHATSAPP_PHONE_NUMBER_ID` | Phone number ID (not the digits clients dial) |
| `WHATSAPP_WABA_ID` | WhatsApp Business Account ID (optional, used by `check-meta`) |
| `WHATSAPP_CATALOG_ID` | Meta Commerce catalog ID linked to this WABA — powers **See our cars** product list |
| `WHATSAPP_VERIFY_TOKEN` | Any long random string **you** invent — you paste the same value into Meta. Do **not** leave the config default `change-me-verify-token` on a public host (see Troubleshooting) |
| `WHATSAPP_APP_SECRET` | App Dashboard → Settings → Basic → App Secret |
| `PUBLIC_BASE_URL` | Public origin of this process, no trailing slash, e.g. `https://abc.ngrok-free.app` |
| `APPLICATION_LINK` | URL sent after a successful qualify |
| `STOCK_LINK` | Fallback URL if the catalog is empty or product_list send fails |
| `AGENT_NOTIFY_WEBHOOK_URL` | Optional. POST JSON on human handover (and exhausted follow-ups if enabled). See [OPERATIONS.md](./OPERATIONS.md) |
| `AGENT_HANDOVER_NUMBER` | Optional. Copied onto that JSON only — the bot does not WhatsApp it |
| `NODE_ENV` | `production` on a real host (forces webhook HMAC) |

`WHATSAPP_WABA_ID` and `WHATSAPP_CATALOG_ID` in `.env.example` / `src/config.js` default to the **Melrose** WABA and catalog. Override both if this process is not Melrose, or boot will link the wrong catalog.

```bash
cp .env.example .env
```

## 2. Coexistence (keep the Business App)

Connect the number that is **already registered on WhatsApp Business App** — do **not** use a migrate/API-only path that removes the phone app.

1. WhatsApp Manager / Embedded Signup: choose **connect existing WhatsApp Business app account** (Coexistence / Business app onboarding).
2. Verify on the handset (in-app code, SMS, or QR). App version must be **≥ 2.24.17**.
3. Do not uninstall WhatsApp Business from the phone.
4. After connect, 1:1 chats sync. Labels / greeting / quick replies stay **in the app only**.

If Meta only offers “migrate number to API” and warns the Business App will stop: **cancel** — that is not Coexistence.

## 3. Run the bot where Meta can reach it

Local:

```bash
npm install
npm start
```

In another terminal, tunnel port 3000 (ngrok, cloudflared, or similar):

```bash
ngrok http 3000
```

Set `PUBLIC_BASE_URL` to that `https://…` origin and restart.

Production: any Node 18+ host (Render, Railway, Fly, a VM). Prefer durable chat history via Supabase (`DATABASE_URL`) — see [SUPABASE_SETUP.md](./SUPABASE_SETUP.md). Health check: `GET /health`.

## 4. Point Meta at `/webhook`

Developer app → **WhatsApp → Configuration** (or the webhook panel on API Setup):

- Callback URL: `{PUBLIC_BASE_URL}/webhook`
- Verify token: exactly `WHATSAPP_VERIFY_TOKEN`
- Subscribe to **messages**

Meta sends `GET /webhook?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`. A 200 with the challenge means the handshake worked. Live returns that challenge as **HTML** (`res.send`); PR #116 serves `text/plain` + `nosniff`.

Then message the business number from a personal phone. You should get an **interactive menu** (tappable options), not only plain text.

## 5. Confirm credentials

```bash
npm run check:meta
```

This loads `.env`, checks missing keys / blank copy, and `GET`s the phone number on Graph. If this fails, the token or phone-number ID is wrong — do not debug the menu tree yet.

## 6. Send a first message

**Template** (works even if they have not messaged you). Meta ships `hello_world` on new apps:

```bash
npm run send:test -- --to 2782XXXXXXXX --template hello_world --lang en_US
```

Use the client number in international form, no `+` or spaces (`2782…` not `082…`).

**Live pilot:** text the business number → tap **Qualify me** → walk licence → income → credit → confirm.

Free-form bot text (and interactive menus) only work inside the **24-hour** window after *they* message you (or after a template they reply to). If Graph returns `#131047`, use a template.

## 7. Before real clients

1. Confirm `src/content/copy.js` matches the Melrose PDF script (already loaded).
2. Set real `APPLICATION_LINK` (Google Form). Keep `STOCK_LINK` as fallback only.
3. Put a **system user** permanent token in `WHATSAPP_TOKEN` (dashboard tokens expire). Token needs catalog read access for `WHATSAPP_CATALOG_ID`.
4. Keep `WHATSAPP_APP_SECRET` set. Production rejects unsigned webhook POSTs.
5. Submit any templates you need outside 24h in WhatsApp Manager.
6. Add a payment method on the WABA if you will send paid template conversations.
7. Confirm catalog products with `npm run check:catalog`. **See our cars** sends a live Meta `product_list`. On live, only a `referred_product` **text** inquiry or an `order` cart advances STOCKLIST — tapping a car (Meta `interactive.type=product`) is dropped after webhook 200 (PR #119), and free-text “I like the Polo” silent-holds (PR #120).

## 8. How the interactive menu works

| Layer | Role |
|---|---|
| `src/fsm/states.js` | Branching tree: option key → next state; `optionTitles` = button labels |
| `src/content/copy.js` | Body text above the buttons |
| `src/transport/whatsapp.js` | Graph `type=interactive` (reply buttons ≤3, else list) |
| `POST /webhook` | Accepts `text`, `interactive` (`button_reply` / `list_reply` only — **not** `product`), catalog `order`, `image`, `document`. Returns **200 before** FSM / Graph media download. |

Staff can still reply in the WhatsApp Business app on the same thread (Coexistence). The bot goes quiet after `help` / `stop` / handover, and after any **agent desk** reply (silent takeover until Release to bot — [AGENT_DESK.md](./AGENT_DESK.md)).

Customer images and documents show on the desk when Graph download succeeds **and** the webhook MIME (or, after PR #118, the Graph download MIME) is allowlisted. Meta often labels PDFs `application/octet-stream`; live then stores `(media unavailable)` even though Graph returned `application/pdf`. Other inbound types (audio, video, sticker, …) store a placeholder row and skip the menu. The webhook returns **200 before** media download — a failed download is a permanent `(media unavailable)` row, not a Meta retry. Staff paste/attach images still reach WhatsApp; the desk transcript does not keep those outbound bytes. Details: [OPERATIONS.md](./OPERATIONS.md), [AGENT_DESK.md](./AGENT_DESK.md).

## Troubleshooting

| Symptom | Check |
|---|---|
| Webhook verify fails | `WHATSAPP_VERIFY_TOKEN` matches Meta; URL is `https` and ends with `/webhook` |
| Browser hitting `/webhook?hub.challenge=…` executes HTML / desk login stolen | Live `GET /webhook` `res.send(challenge)` is `text/html`. Change `WHATSAPP_VERIFY_TOKEN` off `change-me-verify-token`. PR #116. [OPERATIONS.md](./OPERATIONS.md) |
| POST 403 | `WHATSAPP_APP_SECRET` must match the app that signed the webhook |
| POST 503 in production | App secret missing |
| Taps do nothing | Webhook subscribed to **messages**; bot logs show `interactive` inbound |
| Customer went quiet after typing `ok` / `1` / `thanks` / `yes please` / `good thanks` | Exact free-text labels + off-menu second miss → silent hold. Trailing politeness is not on live `optionLabels` (PR #121). Staff **Release to bot** (or Take over). Details: [OPERATIONS.md](./OPERATIONS.md) |
| Customer typed `yes` twice; CRM shows licence answered but they never saw it | Shared `yes`/`y`/`1` on employment then licence. Live does not bind free-text to the prompt timestamp (PR #117). |
| Tapped a car in View catalog; no desk bubble; still on stocklist | Live extract drops `interactive.type=product` after 200 (PR #119). Ask them to type a qualify phrase (`check if i qualify`) or tap **Check if I qualify**, or merge #119. |
| “I like the Polo” then silence | STOCKLIST copy invites that text; live treats it as off-menu (PR #120). |
| Licence / payslip PDF on desk is `(media unavailable)` though they sent it | Webhook MIME `application/octet-stream` beats Graph `application/pdf` on live (PR #118). Ask them to resend. |
| Soft-closed “when can I start …?” restarted the menu | Live reopen keyword `start` is whole-word-in-sentence. Exact-reopen hosts require the whole message to be `hi` / `hello` / `start` / `restart`. [OPERATIONS.md](./OPERATIONS.md) |
| Customer vanished after staff deleted the desk chat | Soft-delete hides the inbox row; it does not erase WhatsApp or transcripts. Hold-revive clears `agentTakenOver` and undeletes on the next inbound. [AGENT_DESK.md](./AGENT_DESK.md) |
| Desk says App-Link sent but they never got the form URL | Live auto-tag substring-matches `send it` (`don't send it` still stamps the label). FSM only sends on an **exact** `FINAL_CONSENT` yes. [AGENT_DESK.md](./AGENT_DESK.md) |
| Reply / labels hit the wrong number after **Message a number** | Emergency Send selects that WA before chrome updates; Assign **Save** re-reads `state.selected`. [AGENT_DESK.md](./AGENT_DESK.md) |
| Desk download 500 on `Payslip – March.pdf` / similar | Bytes are stored. Live `Content-Disposition` rejects en/em dashes. PR #111. [AGENT_DESK.md](./AGENT_DESK.md) |
| Bot restarted itself; last inbound never got a menu | Idle Postgres pool drop with no `error` listener (needs `DATABASE_URL`). After webhook 200 Meta will not retry. PR #110. [OPERATIONS.md](./OPERATIONS.md) |
| Staff Release never completes; that customer stays silent | Live Graph `fetch` / outbound transcript append have no timeout under the per-number session lock. Hung Meta I/O or hung Postgres after Graph OK queues Release until restart. PRs #113 / #114. [OPERATIONS.md](./OPERATIONS.md) |
| Duplicate row in `data/logs/leads.jsonl` after a deploy | `LEAD_LOGGER=file` appends again if `lastLoggedLeadKey` never landed. [OPERATIONS.md](./OPERATIONS.md) |
| CRM/Slack never got a handover ping | `AGENT_NOTIFY_WEBHOOK_URL` empty or non-2xx (live does not retry). Unqualified / Send-link / desk takeover do not notify. [OPERATIONS.md](./OPERATIONS.md) |
| `check:catalog` lists the wrong cars | You left the Melrose `WHATSAPP_CATALOG_ID` / `WHATSAPP_WABA_ID` defaults |
| Send `#100` | Payload had a non-Graph field (this bot strips `mediaSlot`) |
| Send `#190` | Token expired — create a system-user token |
| Send `#131047` | Outside 24h — use a template |
| Empty replies | Copy key blank or env links unset |
| `check-meta` Graph fail | Wrong token, phone-number ID, or app does not own that WABA |
| Coexistence missing | You used migrate/API-only; reconnect with Business app onboarding |

Day-2 webhook, session, and follow-up behaviour: [OPERATIONS.md](./OPERATIONS.md). Staff inbox: [AGENT_DESK.md](./AGENT_DESK.md).
