# Wallet & payments assessment

A small Node.js / TypeScript / Express service with ledger-derived balances,
idempotent transfers, authenticated asynchronous provider webhooks and daily reconciliation.
**Local assessment, not a deployable money service.** No real provider, customer data, keys or payments.

## Run

Node 22 or later and npm. Tested versions and commands are recorded in VERIFICATION.md.

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run demo
# Bash:
WEBHOOK_SECRET='local-test-secret-change-me' npm start
# PowerShell alternative:
# $env:WEBHOOK_SECRET='local-test-secret-change-me'; npm start
```

The server binds **127.0.0.1:3000** only. PORT is configurable. Nothing is persisted:
a restart clears wallets, journal, idempotency records and the webhook inbox.
One process only: **do not use cluster, multiple replicas or multiple service instances.**
Authentication/authorization is deliberately out of this assessment's scope; every
non-webhook endpoint is unauthenticated. Do not expose this server to a network.

`npm run demo` runs a self-contained HTTP scenario on a temporary loopback port, creates
and funds Alice/Bob through signed webhooks, transfers money, prints the complete
ledger and generates all three reconciliation mismatch categories.

## API

All bodies are strict JSON. Unknown fields are rejected. Supported currencies: NGN, USD.
A user has exactly one wallet/currency. IDs use letters, digits, underscore and hyphen.
Requests specify positive safe-integer minor units (100 NGN minor units = ₦1;
100 USD minor units = $1). Floating values, unsafe integers, zero and negatives are rejected.
Ledger arithmetic uses BigInt. Derived balances, debt and journal amounts are **decimal
strings** in responses so aggregations cannot overflow JSON's safe numeric range.
Request/top-up gross amounts are safe integers, echoed as numbers.

| Endpoint | Purpose |
| --- | --- |
| POST /wallets | `{"userId":"alice","currency":"NGN"}` → zero-funded wallet (201) |
| GET /wallets/:userId | Derived `balanceMinor`, `debtMinor`; there is no edit-balance API |
| POST /transfers | `{"fromUserId":"alice","toUserId":"bob","amountMinor":80,"currency":"NGN"}`, plus `Idempotency-Key` |
| POST /topups | `{"userId":"alice","amountMinor":100,"currency":"NGN"}` → pending top-up with providerReference (201) |
| GET /topups/:id | Pending/successful/refunded status and gross/refunded amounts |
| POST /webhooks/provider | Signed result → 202 after inbox acceptance |
| GET /webhook-events/:id | queued / processed / quarantined, with reason code |
| GET /ledger | Read-only journal snapshot, for assessment inspection |
| POST /reconciliation | JSON report below → mismatch lists |
| GET /health | Liveness and explicit store boundary |

Failures return `{"error":{"code":"..."}}`. Important codes:
INVALID_REQUEST (400), INVALID_JSON (400), IDEMPOTENCY_KEY_REQUIRED (400),
SAME_WALLET (400), WALLET_NOT_FOUND (404), WALLET_EXISTS (409),
IDEMPOTENCY_CONFLICT (409), INSUFFICIENT_FUNDS (422), CURRENCY_MISMATCH (422).
Provider errors: INVALID_SIGNATURE (401), JSON_REQUIRED (415), EVENT_CONFLICT (409).
Bodies are capped at 64 KiB; compressed webhook bodies are rejected. There are no
external requests in transfer processing.

## Ledger & concurrency

Each immutable journal row has **one debit and one credit of the exact same
positive amount in the same currency**. There is no separate editable balance column.
Account conventions:

- wallet:<user> — credit-normal customer liability / spendable wallet.
- provider-clearing:<currency> — debit-normal simulated provider asset.
- receivable:<user> — debit-normal customer debt owed to the platform.

A transfer debits the sender's wallet and credits the recipient's wallet (or their
receivable first, if they owe refund debt). A top-up debits provider clearing and
credits the wallet. Currency is checked before any entry is appended.
The entire candidate journal batch is validated before one append; no await or
external I/O can interrupt a check-and-append critical section.

Every transfer and provider settlement/refund runs through **one serial Promise queue**.
The balance check and journal append are synchronous in its callback, so two debits
cannot both spend the same available balance. This is correct for a single Node process
and this in-memory store, not a claim of safety across servers.

An idempotency key is reserved synchronously **before** the queued operation starts;
the record holds its canonical request fingerprint and Promise of its first result.
Identical retries, including while pending, join that same Promise and replay the
same status/body (including transfer ID and expected business errors). Reordered
JSON keys do not change the fingerprint. Changed validated payload → 409. Keys are
global in this demo, retained until process exit. Invalid schema requests are rejected
before key reservation. In production, scope keys by authenticated principal and
persist their results transactionally with the journal.

## Provider contract & webhooks

Set `X-Provider-Signature` to the 64-character hex **HMAC-SHA256 of the exact raw UTF-8
request body** using WEBHOOK_SECRET. No prefix. It is compared in constant time after
length/encoding checks. JSON is parsed only after authentication, before the global
JSON middleware can transform it.

```json
{
  "eventId": "evt_123",
  "providerReference": "testpay_REFERENCE_FROM_TOPUP",
  "type": "succeeded",
  "amountMinor": 100,
  "currency": "NGN",
  "occurredAt": "2026-12-07T09:00:00Z"
}
```

A refund uses `type: "refunded"` and the **incremental partial-refund amount**,
NOT a cumulative total. Every distinct refund MUST have a stable unique eventId.
Retries preserve eventId and payload. Reused ID + changed payload → 409 rather than
silently discarding an amendment. Success amount and currency must match the top-up.
Multiple different success IDs cannot credit the same top-up twice.

The HTTP handler verifies/validates, inserts into its inbox, schedules processing and
returns **202**, without waiting for ledger work or provider calls. This is acceptance,
not proof of settlement. A worker processes each event through the same money queue.
Unknown references, excess refunds or amount/currency mismatches are quarantined
with a reason exposed at GET /webhook-events/:id; they do not partially mutate money.
The demo has no automated quarantine retry or admin mutation API.

Refunds before success are held against the pending top-up. On success, gross credit
and previously received refunds are posted as one atomic batch. Refunds after success
are posted once. Full or partial refunds do not allow a later success to recredit.
A refund-before-success can stay pending indefinitely if success never arrives;
reconciliation/manual investigation must resolve it, not an invented success.

**Spent funds policy:** recover as much as possible from the user's available wallet,
then debit a separate customer receivable for the shortfall and credit provider clearing.
The spendable wallet never becomes negative. Future top-ups AND incoming transfers
repay that receivable before becoming spendable. The platform bears the liquidity and
credit risk until collected. This is an explicit assessment policy, not a claim that
it is legally/commercially approved; production requires agreement on debt recovery,
notifications, limits, disputes and loss write-off rules.

**Durability caveat:** an in-memory inbox can lose an acknowledged event on a crash,
and both idempotency/replay memory and money disappear on restart. This is unavoidable
for the explicitly chosen assessment store, not hidden behind the word “production”.
A real service needs a durable authenticated inbox committed before 2xx,
transactional accounting/deduplication and a retry/dead-letter worker.

## Daily reconciliation

Use UTC **provider success/settlement occurredAt**, not request creation time.
Reports list successful payments for that day, **gross before refunds**, in minor units.
Refunds are separate movements and should have a separate report in production.

```json
{
  "date": "2026-12-07",
  "payments": [
    { "providerReference": "testpay_REFERENCE", "amountMinor": 100, "currency": "NGN" }
  ]
}
```

POST /reconciliation returns `providerOnly`, `internalOnly` and
`amountMismatches` (also includes currency mismatches with both sides).
Duplicate references and invalid calendar dates are rejected, not silently overwritten.
Pending top-ups are not successful internal payments.

With a running server, a CLI sends a made-up JSON report to that store:

```sh
npm run reconcile -- examples/provider-report.json
# Optional loopback server:
npm run reconcile -- path/to/report.json http://127.0.0.1:3000
```

A separate process does not share the in-memory store; the CLI deliberately calls
the running HTTP endpoint instead. The static example contains placeholder references.
Use the demo for a reproducible populated reconciliation with real generated references.

## GeekGenix Stripe work — factual scope and recovery policy

At GeekGenix, I built Stripe checkout and webhook reconciliation with Express and
MongoDB, treating the checkout and provider events as one payment workflow rather
than assuming a successful redirect settled the payment. The exact historical
retry/polling implementation is not documented in this submission, so I do not
attribute the following mechanisms to that former system: in **this assessment**,
a late event settles a pending top-up when received; a repeated event is deduplicated
and a second success cannot recredit; if no event arrives, the payment remains pending
and reconciliation surfaces a provider-only settlement for investigation. A production
recovery would query the provider server-to-server and feed authenticated evidence
through the same idempotent settlement path. That last provider-fetch flow is a
proposed extension, not implemented here. This test provider's generic HMAC is not
Stripe's timestamped signature protocol and must not be reused as a Stripe verifier.

## Tests / production next steps

See test/wallet.test.ts for HTTP and service regressions: simultaneous and completed
idempotent retries, changed payload conflicts, replayed insufficient-funds errors,
concurrent overdraft, raw-signature failures, duplicates and out-of-order refunds,
spent-funds debt and recovery, event quarantine, reconciliation mismatches, malformed/
oversized JSON, safe-integer boundaries and balanced journal snapshots.

For production, replace the in-memory store with database transactions, durable
unique constraints on scoped idempotency/event/provider IDs and appropriate account
locking (ordered row locks or serializable isolation with retry); commit journal and
cached outcome together. Enforce account/currency constraints and immutable journal
permissions in the database. Add identity, authorization, TLS, rate limits, secrets
rotation, bounded inbox/backpressure, retry/dead-letter monitoring, structured metrics,
audit trails, provider retrieval, reconciled payout/refund reports, incident response,
backups, crash/restart tests, load tests, and user-approved retention/recovery policies.
None of those are claimed as completed by this small assessment.

AI coding assistance was used in preparing this repository and its tests/documentation.
This is not represented as unassisted work. No private employer code or real payment
data was used.
