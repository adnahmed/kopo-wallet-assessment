import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { WalletService } from '../src/service.js';
import { createApp } from '../src/app.js';

const secret = 'test-only-not-a-production-secret';
const occurredAt = '2026-12-07T09:00:00Z';
function fixture() {
  const service = new WalletService();
  service.createWallet('alice', 'NGN');
  service.createWallet('bob', 'NGN');
  return { service, api: request(createApp(service, secret)) };
}
async function settle(service: WalletService, userId: string, amountMinor: number) {
  const topup = service.createTopup({ userId, currency: 'NGN', amountMinor });
  service.acceptEvent({ eventId: topup.id, providerReference: topup.providerReference,
    type: 'succeeded', amountMinor, currency: 'NGN', occurredAt });
  await service.drain();
  return topup;
}

test('pending retries share the exact Promise; changed payload conflicts before settlement', async () => {
  const { service } = fixture();
  await settle(service, 'alice', 100);
  const body = { fromUserId: 'alice', toUserId: 'bob', amountMinor: 50, currency: 'NGN' as const };
  const first = service.transfer('pending', body);
  assert.strictEqual(service.transfer('pending', body), first);
  const conflict = await service.transfer('pending', { ...body, amountMinor: 60 });
  assert.equal(conflict.status, 409);
  assert.equal((await first).status, 201);
  assert.equal(service.wallet('alice').balanceMinor, '50');
});

test('multiple early partial refunds then full refund never resurrect funds on success retry', async () => {
  const { service } = fixture();
  const topup = service.createTopup({ userId: 'alice', amountMinor: 100, currency: 'NGN' });
  for (const [eventId, amountMinor] of [['partial', 30], ['rest', 70]] as const) {
    service.acceptEvent({ eventId, providerReference: topup.providerReference,
      type: 'refunded', amountMinor, currency: 'NGN', occurredAt });
  }
  await service.drain();
  assert.equal(service.topup(topup.id).status, 'refund_pending');
  for (const eventId of ['success', 'repeat']) {
    service.acceptEvent({ eventId, providerReference: topup.providerReference,
      type: 'succeeded', amountMinor: 100, currency: 'NGN', occurredAt });
  }
  await service.drain();
  assert.equal(service.wallet('alice').balanceMinor, '0');
  assert.equal(service.wallet('alice').debtMinor, '0');
  assert.equal(service.topup(topup.id).status, 'refunded');
});

test('settlement and competing debits share the same queue as refunds', async () => {
  const { service } = fixture();
  const topup = await settle(service, 'alice', 100);
  service.acceptEvent({ eventId: 'race-refund', providerReference: topup.providerReference,
    type: 'refunded', amountMinor: 60, currency: 'NGN', occurredAt });
  await Promise.all(Array.from({ length: 20 }, (_, i) => service.transfer('race-' + i,
    { fromUserId: 'alice', toUserId: 'bob', amountMinor: 10, currency: 'NGN' })));
  await service.drain();
  const a = service.wallet('alice'), b = service.wallet('bob');
  assert.ok(BigInt(a.balanceMinor) >= 0n);
  assert.equal(BigInt(a.balanceMinor) + BigInt(b.balanceMinor) - BigInt(a.debtMinor), 40n);
});

test('reconciliation normalizes timezone to UTC and ignores pending payments', async () => {
  const { service } = fixture();
  const pending = service.createTopup({ userId: 'bob', amountMinor: 50, currency: 'NGN' });
  const settled = service.createTopup({ userId: 'alice', amountMinor: 100, currency: 'NGN' });
  service.acceptEvent({ eventId: 'offset', providerReference: settled.providerReference,
    type: 'succeeded', amountMinor: 100, currency: 'NGN', occurredAt: '2026-12-08T01:00:00+05:00' });
  await service.drain();
  const result = service.reconcile({ date: '2026-12-07', payments: [] });
  assert.deepEqual(result.internalOnly.map(x => x.providerReference), [settled.providerReference]);
  assert.notEqual(result.internalOnly[0]?.providerReference, pending.providerReference);
  assert.equal(service.reconcile({ date: '2026-12-08', payments: [] }).internalOnly.length, 0);
});

test('duplicate report rows and invalid calendar dates fail instead of being overwritten', async () => {
  const { api } = fixture();
  const row = { providerReference: 'ref', amountMinor: 100, currency: 'NGN' };
  assert.equal((await api.post('/reconciliation').send({ date: '2026-12-07', payments: [row, row] })).status, 400);
  assert.equal((await api.post('/reconciliation').send({ date: '2026-02-30', payments: [] })).status, 400);
});

test('unknown signed event is acknowledged then quarantined without a money mutation', async () => {
  const { service, api } = fixture();
  const raw = JSON.stringify({ eventId: 'unknown', providerReference: 'missing', type: 'succeeded',
    amountMinor: 100, currency: 'NGN', occurredAt });
  const signature = createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal((await api.post('/webhooks/provider').set('Content-Type', 'application/json')
    .set('X-Provider-Signature', signature).send(raw)).status, 202);
  await service.drain();
  assert.deepEqual(service.event('unknown'), { eventId: 'unknown', status: 'quarantined',
    error: 'UNKNOWN_PROVIDER_REFERENCE' });
  assert.equal(service.ledger().length, 0);
});

test('read-only snapshots cannot change account money or top-up state', async () => {
  const { service } = fixture();
  const topup = await settle(service, 'alice', 100);
  const copy = service.ledger();
  copy[0]!.amountMinor = '99999';
  const wallet = service.wallet('alice');
  wallet.balanceMinor = '99999';
  topup.providerReference = 'changed';
  assert.equal(service.wallet('alice').balanceMinor, '100');
  assert.notEqual(service.topup(topup.id).providerReference, 'changed');
});

test('journal account totals agree with independent wallet and refund-debt accounting', async () => {
  const { service } = fixture();
  const topup = await settle(service, 'alice', 100);
  await service.transfer('send', { fromUserId: 'alice', toUserId: 'bob', amountMinor: 80, currency: 'NGN' });
  service.acceptEvent({ eventId: 'refund', providerReference: topup.providerReference,
    type: 'refunded', amountMinor: 50, currency: 'NGN', occurredAt });
  await service.drain();
  const debitNets = new Map<string, bigint>();
  for (const row of service.ledger()) {
    const amount = BigInt(row.amountMinor);
    debitNets.set(row.debitAccount, (debitNets.get(row.debitAccount) ?? 0n) + amount);
    debitNets.set(row.creditAccount, (debitNets.get(row.creditAccount) ?? 0n) - amount);
  }
  assert.equal(debitNets.get('provider-clearing:NGN'), 50n);
  assert.equal(debitNets.get('wallet:alice'), 0n);
  assert.equal(debitNets.get('wallet:bob'), -80n);
  assert.equal(debitNets.get('receivable:alice'), 30n);
  assert.equal([...debitNets.values()].reduce((a, b) => a + b, 0n), 0n);
});
