# Verification record

Verified locally on December 7, 2026, Windows, Node v26.14.0 / npm 11.21.3.
No claim is made of a separate Node 22 CI run, deployment, security certification,
durability across crashes, or distributed correctness.

## Executed checks

- npm run typecheck — exit 0.
- npm test — 33 tests, 33 passed, 0 failed/skipped/cancelled (including audit and strict idempotency regression).
- npm run build — exit 0.
- npm run demo — exit 0; actual loopback HTTP top-ups and transfer, Alice 7000
  minor units / Bob 5000; provider-only, internal-only and amount mismatch present.
- Reconciliation CLI is also exercised against a running loopback store by tests.
- npm audit --audit-level=low — exit 0, found 0 vulnerabilities at verification time.
- git diff --cached --check — exit 0 before publication.
- Staged secret review — only explicit non-production demo/test webhook secrets and
  environment-variable references found. No .env, credentials, customer data, private
  employer source or outreach emails are included.

Tests cover every mandatory scenario from the brief plus pending Promise sharing,
failure replay, changed-body conflicts, full/partial out-of-order refund transitions,
duplicate success suppression, spent-funds receivable recovery via both funding paths,
quarantine, exact raw HMAC bytes, UTC settlement dates, duplicate report rejection,
nonnegative concurrent accounting, immutable snapshots and safe-integer aggregation.
- The review audit additionally exercised USD/NGN isolation, authenticated invalid
  webhook payloads, queued-before-settlement behavior, gross reconciliation after
  full refunds, and 500 deterministic mixed operations against an independent
  wallet/debt model; no discrepancies were found.

## Review findings / boundaries

- Money changes are journal-derived and serialized within one process.
- Each journal row posts the same positive integer amount to debit and credit
  accounts of the same currency. Candidate batches validate before append.
- Signature verification is over raw bytes before JSON parsing.
- Unauthenticated non-webhook API endpoints are intentional local-assessment
  endpoints, not publicly safe endpoints. Server binds loopback only.
- In-memory webhook acknowledgement, ledger and idempotency are not crash-durable.
  Do not deploy multiple replicas or use real money. README lists production work.
- Refund credit risk and future-credit recovery are documented design decisions,
  not an assertion of commercial/legal approval.
- The historical GeekGenix paragraph deliberately separates confirmed work from
  proposed late/missing-event recovery; it invents no prior implementation details.
- Follow-up review found and corrected validation taking precedence over a reserved
  idempotency key: a changed schema-invalid body formerly returned 400 instead of
  409. The new focused test failed before the fix and passed after; all 33 tests,
  typecheck, build, demo and dependency audit then passed.
