# Wallet & payments assessment

Node.js / TypeScript / Express, using the **single-process in-memory store allowed
by the brief**. No real provider or payments. Detailed API and accounting notes:
[docs/design.md](docs/design.md).

## Run

Node 22+ and npm (verified runtime/commands in [VERIFICATION.md](VERIFICATION.md)).

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run demo
# Bash:
WEBHOOK_SECRET='local-test-secret-change-me' npm start
# PowerShell:
# $env:WEBHOOK_SECRET='local-test-secret-change-me'; npm start
```

Server: **127.0.0.1:3000** (PORT configurable). Restarting clears all state.
Use one process only, not cluster or multiple replicas. Non-webhook endpoints are
unauthenticated assessment endpoints; do not expose this server or use real money.
The self-contained demo uses a temporary loopback port and prints the ledger and
all three reconciliation mismatch categories.

## Requirements & design decisions

| Requirement | Implementation |
| --- | --- |
| One NGN or USD wallet per user | POST /wallets; GET /wallets/:userId; duplicate users rejected |
| Integer minor units; ledger-derived balance | Safe integer inputs, BigInt arithmetic; balances/debt/journal amounts returned as exact decimal strings |
| Double-entry money movements | Immutable rows, each with equal debit/credit in one currency; no balance-edit API |
| POST /transfers | fromUserId, toUserId, amountMinor, currency; required Idempotency-Key |
| Concurrent debits cannot overdraw | One serial queue; synchronous balance-check/journal-append critical section |
| Idempotent retry, including in progress | Reserve a canonical request fingerprint and the first result Promise before yielding; same result/status/ID replayed; any changed parsed body returns 409 |
| POST /topups | Creates a pending top-up and generated providerReference |
| Signed, duplicate/out-of-order events | Raw-body HMAC, inbox deduplication, async worker, one settlement per top-up |
| Daily reconciliation | Endpoint and CLI compare gross successful top-ups by UTC provider-settlement day |
| Required tests | Automated retry, concurrent overdraw, out-of-order refund, bad signature and reconciliation tests, plus edge cases |

Input errors use clear JSON codes; examples include INVALID_REQUEST (400),
WALLET_NOT_FOUND (404), IDEMPOTENCY_CONFLICT (409), CURRENCY_MISMATCH (422) and
INSUFFICIENT_FUNDS (422). Full request/error contract is in docs/design.md.

## Provider webhooks & refunds

POST /webhooks/provider with Content-Type: application/json.
X-Provider-Signature is the 64-character hex HMAC-SHA256 of the **exact raw body**,
using WEBHOOK_SECRET; verified before JSON parsing with timingSafeEqual.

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

A refunded event carries the **incremental** partial-refund amount. Retry with the
same event ID/payload; changed content under the same ID returns 409. Success must
match the top-up amount/currency. Duplicate success cannot credit twice. A refund
received first is held, then gross settlement and refund post atomically on success.
Invalid transitions are quarantined without partial journal writes.

The provider gets 202 after validation/inbox acceptance, without awaiting ledger work.
GET /webhook-events/:id exposes queued/processed/quarantined status.
This in-memory acknowledgement is **not crash-durable**.

**Spent-funds policy:** recover available wallet funds first, then record the shortfall
as a separate customer receivable. Spendable balance stays nonnegative. Future top-ups
and incoming transfers repay that debt before becoming spendable. The platform bears
the credit/liquidity risk; production needs an agreed debt/dispute/loss policy.

## Reconciliation

POST /reconciliation accepts the JSON shape in examples/provider-report.json.
It returns providerOnly, internalOnly and amountMismatches (including currency
mismatches). Reports use **gross successful amounts before refunds**, grouped by
UTC success occurredAt. Pending top-ups are excluded; duplicate references are rejected.

With a running server: `npm run reconcile -- examples/provider-report.json`.
The CLI calls that running store; another process cannot share in-memory balances.
The static report is deliberately made up; `npm run demo` produces populated mismatches.

## GeekGenix Stripe work — confirmed scope

At GeekGenix, I built Stripe checkout and webhook reconciliation with Express and
MongoDB, treating checkout and payment events as one workflow rather than treating
a successful redirect as settlement. The exact historical handling of late, duplicate
and missing events still needs confirmation; I do not claim the assessment's mechanisms
were that former implementation. Here, late success settles a pending top-up,
duplicate events/successes cannot recredit, and missing success remains pending for
reconciliation/investigation. A production provider-status recovery job would feed
verified evidence through the same settlement path; that job is not implemented here.
The generic HMAC test contract is not Stripe's timestamped signature protocol.

## Production changes

Use durable database transactions and account locking, with unique scoped idempotency,
provider-reference and event constraints. Commit the journal and replay result together;
persist the authenticated inbox before acknowledgement, with retries/dead-letter alerts.
Add authentication/authorization, TLS, rate limits/backpressure, immutable journal
permissions, observability, backup/restart/load testing and provider-side recovery.
The current implementation deliberately does not claim those production guarantees.

AI coding assistance was used; no private employer code or real payment data was used.
