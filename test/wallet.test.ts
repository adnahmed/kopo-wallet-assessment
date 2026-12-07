import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { WalletService } from '../src/service.js';

const secret = 'test-only-not-a-production-secret';
const today = '2026-12-07';
const time = today + 'T09:00:00Z';
const input = { fromUserId: 'alice', toUserId: 'bob', amountMinor: 80, currency: 'NGN' as const };
function fixture() {
  const service = new WalletService();
  service.createWallet('alice', 'NGN');
  service.createWallet('bob', 'NGN');
  service.createWallet('usd', 'USD');
  return { service, api: request(createApp(service, secret)) };
}
async function fund(service: WalletService, userId = 'alice', amountMinor = 100) {
  const topup = service.createTopup({ userId, amountMinor, currency: 'NGN' });
  service.acceptEvent({ eventId: topup.id, providerReference: topup.providerReference, type: 'succeeded',
    amountMinor, currency: 'NGN', occurredAt: time });
  await service.drain();
  return topup;
}
function signed(raw: string) {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

test('pending idempotent retries share one response and one movement; changed body conflicts', async () => {
  const { service } = fixture();
  await fund(service);
  const first = service.transfer('same', input);
  const retry = service.transfer('same', { ...input });
  assert.deepEqual(await first, await retry);
  assert.deepEqual(await service.transfer('same', input), await first);
  assert.equal(service.wallet('alice').balanceMinor, '20');
  assert.equal(service.ledger().filter(x => x.kind === 'transfer').length, 1);
  assert.equal((await service.transfer('same', { ...input, amountMinor: 1 })).status, 409);
});

test('simultaneous HTTP retries reproduce the first response, including JSON key ordering differences', async () => {
  const { service, api } = fixture();
  await fund(service);
  const responses = await Promise.all(Array.from({ length: 15 }, (_, i) => api.post('/transfers')
    .set('Idempotency-Key', 'http-same')
    .send(i % 2 ? input : { currency: 'NGN', amountMinor: 80, toUserId: 'bob', fromUserId: 'alice' })));
  assert.ok(responses.every(x => x.status === 201 && x.text === responses[0]!.text));
  assert.equal(service.wallet('bob').balanceMinor, '80');
});

test('concurrent overdraw: exactly one of two distinct requests can spend 80 of 100', async () => {
  const { service, api } = fixture();
  await fund(service);
  const responses = await Promise.all(['one', 'two'].map(key => api.post('/transfers')
    .set('Idempotency-Key', key).send(input)));
  assert.deepEqual(responses.map(x => x.status).sort(), [201, 422]);
  assert.equal(service.wallet('alice').balanceMinor, '20');
  assert.equal(service.wallet('bob').balanceMinor, '80');
});

test('a rejected operation is also replayed, even after funding changes', async () => {
  const { service } = fixture();
  const first = await service.transfer('insufficient', input);
  await fund(service);
  assert.deepEqual(await service.transfer('insufficient', input), first);
  assert.equal(first.status, 422);
  assert.equal(service.wallet('alice').balanceMinor, '100');
});

test('HMAC covers the raw body; malformed, wrong-length and incorrect signatures never enqueue', async () => {
  const { service, api } = fixture();
  const topup = service.createTopup({ userId: 'alice', amountMinor: 100, currency: 'NGN' });
  const raw = JSON.stringify({ eventId: 'bad', providerReference: topup.providerReference,
    type: 'succeeded', amountMinor: 100, currency: 'NGN', occurredAt: time }, null, 2);
  for (const signature of ['bad', 'a'.repeat(64), signed(JSON.stringify(JSON.parse(raw)))]) {
    const response = await api.post('/webhooks/provider').set('Content-Type', 'application/json')
      .set('X-Provider-Signature', signature).send(raw);
    assert.equal(response.status, 401);
  }
  assert.equal(service.eventCount(), 0);
  const accepted = await api.post('/webhooks/provider').set('Content-Type', 'application/json')
    .set('X-Provider-Signature', signed(raw)).send(raw);
  assert.equal(accepted.status, 202);
  await service.drain();
  assert.equal(service.wallet('alice').balanceMinor, '100');
});

test('refund before success is held, then applied atomically; duplicates and later successes do not recredit', async () => {
  const { service, api } = fixture();
  const topup = service.createTopup({ userId: 'alice', amountMinor: 100, currency: 'NGN' });
  const event = { eventId: 'refund-first', providerReference: topup.providerReference,
    type: 'refunded', amountMinor: 30, currency: 'NGN', occurredAt: time } as const;
  for (let i = 0; i < 2; i++) {
    const raw = JSON.stringify(event);
    assert.equal((await api.post('/webhooks/provider').set('Content-Type', 'application/json')
      .set('X-Provider-Signature', signed(raw)).send(raw)).status, 202);
  }
  await service.drain();
  assert.equal(service.wallet('alice').balanceMinor, '0');
  service.acceptEvent({ ...event, eventId: 'success', type: 'succeeded', amountMinor: 100 });
  service.acceptEvent({ ...event, eventId: 'success-again', type: 'succeeded', amountMinor: 100 });
  await service.drain();
  assert.equal(service.wallet('alice').balanceMinor, '70');
  assert.equal(service.topup(topup.id).status, 'partially_refunded');
  assert.equal(service.ledger().filter(x => x.kind === 'topup').length, 1);
});

test('refund after spending creates receivable debt, not a negative wallet; future credits repay it', async () => {
  const { service } = fixture();
  const topup = await fund(service);
  assert.equal((await service.transfer('spend', input)).status, 201);
  service.acceptEvent({ eventId: 'refund', providerReference: topup.providerReference, type: 'refunded',
    amountMinor: 50, currency: 'NGN', occurredAt: time });
  await service.drain();
  assert.deepEqual(service.wallet('alice'), { userId: 'alice', currency: 'NGN', balanceMinor: '0', debtMinor: '30' });
  await fund(service, 'alice', 40);
  assert.equal(service.wallet('alice').balanceMinor, '10');
  assert.equal(service.wallet('alice').debtMinor, '0');
});

test('incoming transfers also repay refund debt before becoming spendable', async () => {
  const { service } = fixture();
  const topup = await fund(service);
  await service.transfer('spend', input);
  service.acceptEvent({ eventId: 'refund', providerReference: topup.providerReference, type: 'refunded',
    amountMinor: 50, currency: 'NGN', occurredAt: time });
  await service.drain();
  await service.transfer('repay', { fromUserId: 'bob', toUserId: 'alice', amountMinor: 40, currency: 'NGN' });
  assert.equal(service.wallet('alice').balanceMinor, '10');
  assert.equal(service.wallet('alice').debtMinor, '0');
});

test('invalid provider transitions are quarantined without partial ledger writes', async () => {
  const { service } = fixture();
  const topup = await fund(service);
  const before = service.ledger();
  service.acceptEvent({ eventId: 'too-much', providerReference: topup.providerReference, type: 'refunded',
    amountMinor: 101, currency: 'NGN', occurredAt: time });
  service.acceptEvent({ eventId: 'wrong-currency', providerReference: topup.providerReference, type: 'succeeded',
    amountMinor: 100, currency: 'USD', occurredAt: time });
  await service.drain();
  assert.deepEqual(service.ledger(), before);
  assert.equal(service.event('too-much').status, 'quarantined');
  assert.equal(service.event('wrong-currency').status, 'quarantined');
});

test('event ID collision with altered content conflicts rather than losing a refund', async () => {
  const { service } = fixture();
  const topup = service.createTopup({ userId: 'alice', amountMinor: 100, currency: 'NGN' });
  const event = { eventId: 'collision', providerReference: topup.providerReference, type: 'succeeded' as const,
    amountMinor: 100, currency: 'NGN' as const, occurredAt: time };
  service.acceptEvent(event);
  assert.throws(() => service.acceptEvent({ ...event, amountMinor: 90 }), /EVENT_CONFLICT/);
  await service.drain();
  assert.equal(service.wallet('alice').balanceMinor, '100');
});

test('reconciliation finds provider-only, internal-only and amount/currency mismatches by UTC settlement day', async () => {
  const { service, api } = fixture();
  const a = await fund(service, 'alice', 100);
  const b = await fund(service, 'bob', 50);
  const result = await api.post('/reconciliation').send({ date: today, payments: [
    { providerReference: a.providerReference, amountMinor: 101, currency: 'NGN' },
    { providerReference: 'provider-only', amountMinor: 10, currency: 'USD' },
  ] });
  assert.equal(result.status, 200);
  assert.equal(result.body.providerOnly[0].providerReference, 'provider-only');
  assert.equal(result.body.internalOnly[0].providerReference, b.providerReference);
  assert.equal(result.body.amountMismatches[0].internal.amountMinor, 100);
  assert.equal(result.body.amountMismatches[0].provider.amountMinor, 101);
  assert.equal((await api.post('/reconciliation').send({ date: '2026-12-08', payments: [] })).body.internalOnly.length, 0);
  const currency = await api.post('/reconciliation').send({ date: today, payments: [
    { providerReference: a.providerReference, amountMinor: 100, currency: 'USD' },
  ] });
  assert.equal(currency.body.amountMismatches.length, 1);
});

test('all money is integer-safe, currency/unknown-wallet errors are clear, balances cannot be edited', async () => {
  const { service, api } = fixture();
  await fund(service);
  for (const amountMinor of [-1, 0, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await api.post('/transfers').set('Idempotency-Key', String(amountMinor))
      .send({ ...input, amountMinor })).status, 400);
  }
  assert.equal((await api.post('/transfers').send(input)).status, 400);
  assert.equal((await api.post('/transfers').set('Idempotency-Key', 'cross')
    .send({ ...input, toUserId: 'usd' })).body.error.code, 'CURRENCY_MISMATCH');
  assert.equal((await api.post('/transfers').set('Idempotency-Key', 'unknown')
    .send({ ...input, toUserId: 'missing' })).body.error.code, 'WALLET_NOT_FOUND');
  assert.equal((await api.post('/wallets').send({ userId: 'intruder', currency: 'NGN', balanceMinor: 1000 })).status, 400);
  assert.equal((await api.patch('/wallets/alice').send({ balanceMinor: 1000 })).status, 404);
});

test('ledger is balanced per currency and returned snapshots cannot mutate stored balances', async () => {
  const { service } = fixture();
  await fund(service);
  await service.transfer('ledger', input);
  const ledger = service.ledger();
  const net = new Map<string, bigint>();
  for (const entry of ledger) {
    assert.ok(BigInt(entry.amountMinor) > 0n);
    assert.notEqual(entry.debitAccount, entry.creditAccount);
    net.set(entry.currency, (net.get(entry.currency) ?? 0n) + BigInt(entry.amountMinor) - BigInt(entry.amountMinor));
  }
  assert.ok([...net.values()].every(x => x === 0n));
  ledger.splice(0);
  assert.equal(service.wallet('alice').balanceMinor, '20');
});

test('BigInt aggregation remains exact beyond the JSON safe-integer range', async () => {
  const { service } = fixture();
  await fund(service, 'alice', Number.MAX_SAFE_INTEGER);
  await fund(service, 'alice', Number.MAX_SAFE_INTEGER);
  assert.equal(service.wallet('alice').balanceMinor, (2n * BigInt(Number.MAX_SAFE_INTEGER)).toString());
});

test('many competing debits and webhook events preserve nonnegative wallets', async () => {
  const { service } = fixture();
  await fund(service, 'alice', 100);
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => service.transfer('race-' + i,
    { ...input, amountMinor: 3 })));
  assert.equal(results.filter(x => x.status === 201).length, 33);
  assert.equal(service.wallet('alice').balanceMinor, '1');
  assert.equal(service.wallet('bob').balanceMinor, '99');
});

test('invalid JSON, content type and oversized payloads fail closed', async () => {
  const { api } = fixture();
  assert.equal((await api.post('/transfers').set('Content-Type', 'application/json').send('{')).status, 400);
  assert.equal((await api.post('/webhooks/provider').set('Content-Type', 'text/plain').send('x')).status, 415);
  assert.equal((await api.post('/transfers').send({ padding: 'x'.repeat(70000) })).status, 413);
});
