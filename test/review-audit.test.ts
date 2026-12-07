import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { WalletService } from '../src/service.js';
import { createApp } from '../src/app.js';
import type { Currency } from '../src/schema.js';

const secret = 'review-test-only-webhook-secret';
const occurredAt = '2026-12-07T09:00:00Z';

test('USD top-up, transfer and refund are isolated from NGN money', async () => {
  const service = new WalletService();
  const api = request(createApp(service, secret));
  for (const [userId, currency] of [['alice', 'USD'], ['bob', 'USD'], ['ngn', 'NGN']] as const)
    assert.equal((await api.post('/wallets').send({ userId, currency })).status, 201);
  const topup = (await api.post('/topups').send({ userId: 'alice', currency: 'USD', amountMinor: 300 })).body;
  const event = { eventId: 'usd-success', providerReference: topup.providerReference,
    type: 'succeeded', amountMinor: 300, currency: 'USD', occurredAt };
  const raw = JSON.stringify(event);
  assert.equal((await api.post('/webhooks/provider').set('Content-Type', 'application/json')
    .set('X-Provider-Signature', createHmac('sha256', secret).update(raw).digest('hex')).send(raw)).status, 202);
  await service.drain();
  assert.equal((await api.post('/transfers').set('Idempotency-Key', 'usd')
    .send({ fromUserId: 'alice', toUserId: 'bob', amountMinor: 100, currency: 'USD' })).status, 201);
  service.acceptEvent({ ...event, eventId: 'usd-refund', type: 'refunded', currency: 'USD', amountMinor: 250 });
  await service.drain();
  assert.equal(service.wallet('alice').balanceMinor, '0');
  assert.equal(service.wallet('alice').debtMinor, '50');
  assert.equal(service.wallet('bob').balanceMinor, '100');
  assert.equal(service.wallet('ngn').balanceMinor, '0');
  assert.ok(service.ledger().every(x => x.currency === 'USD'));
});

test('all validated changes to an already-reserved request return 409', async () => {
  const service = new WalletService(), api = request(createApp(service, secret));
  service.createWallet('alice', 'NGN'); service.createWallet('bob', 'NGN');
  const original = { fromUserId: 'alice', toUserId: 'bob', amountMinor: 1, currency: 'NGN' };
  const first = await api.post('/transfers').set('Idempotency-Key', 'reserved').send(original);
  assert.equal(first.status, 422);
  for (const changed of [{ ...original, amountMinor: 2 }, { ...original, fromUserId: 'missing' },
    { ...original, toUserId: 'missing' }, { ...original, currency: 'USD' }]) {
    assert.equal((await api.post('/transfers').set('Idempotency-Key', 'reserved').send(changed)).status, 409);
  }
  assert.equal((await api.post('/transfers').set('Idempotency-Key', 'reserved').send(original)).text, first.text);
});

test('authenticated malformed JSON and invalid event values never enter the inbox', async () => {
  const service = new WalletService(), api = request(createApp(service, secret));
  for (const raw of ['{', JSON.stringify({ eventId: 'bad', providerReference: 'missing',
    type: 'succeeded', amountMinor: -1, currency: 'NGN', occurredAt })]) {
    const result = await api.post('/webhooks/provider').set('Content-Type', 'application/json')
      .set('X-Provider-Signature', createHmac('sha256', secret).update(raw).digest('hex')).send(raw);
    assert.equal(result.status, 400);
  }
  assert.equal(service.eventCount(), 0);
  assert.equal(service.ledger().length, 0);
});

test('webhook acceptance precedes settlement; pending top-up has no spendable money', async () => {
  const service = new WalletService();
  service.createWallet('alice', 'NGN');
  const topup = service.createTopup({ userId: 'alice', currency: 'NGN', amountMinor: 100 });
  assert.equal(service.wallet('alice').balanceMinor, '0');
  service.acceptEvent({ eventId: 'async', providerReference: topup.providerReference,
    type: 'succeeded', amountMinor: 100, currency: 'NGN', occurredAt });
  assert.equal(service.event('async').status, 'queued');
  assert.equal(service.wallet('alice').balanceMinor, '0');
  await service.drain();
  assert.equal(service.wallet('alice').balanceMinor, '100');
});

test('full refunds preserve gross success amounts for daily reconciliation', async () => {
  const service = new WalletService();
  service.createWallet('alice', 'NGN');
  const topup = service.createTopup({ userId: 'alice', currency: 'NGN', amountMinor: 100 });
  for (const type of ['refunded', 'succeeded'] as const)
    service.acceptEvent({ eventId: type, providerReference: topup.providerReference,
      type, amountMinor: 100, currency: 'NGN', occurredAt });
  await service.drain();
  assert.equal(service.wallet('alice').balanceMinor, '0');
  assert.deepEqual(service.reconcile({ date: '2026-12-07', payments: [
    { providerReference: topup.providerReference, amountMinor: 100, currency: 'NGN' },
  ] }), { date: '2026-12-07', providerOnly: [], internalOnly: [], amountMismatches: [] });
});

test('500 deterministic mixed operations agree with an independent balance/debt model', async () => {
  const service = new WalletService();
  const ids = ['a', 'b', 'c'];
  const expected = new Map(ids.map(id => [id, { available: 0n, debt: 0n }]));
  const topups: { userId: string; reference: string; refundable: number }[] = [];
  for (const id of ids) service.createWallet(id, 'NGN');
  let seed = 1729;
  function random(max: number) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; }
  function credit(id: string, amount: bigint) {
    const m = expected.get(id)!;
    const payDebt = amount < m.debt ? amount : m.debt;
    m.debt -= payDebt; m.available += amount - payDebt;
  }
  function refund(id: string, amount: bigint) {
    const m = expected.get(id)!;
    const recovered = amount < m.available ? amount : m.available;
    m.available -= recovered; m.debt += amount - recovered;
  }
  for (let i = 0; i < 500; i++) {
    const choice = random(3), userId = ids[random(ids.length)]!, amount = random(100) + 1;
    if (choice === 0 || topups.length === 0) {
      const topup = service.createTopup({ userId, currency: 'NGN', amountMinor: amount });
      const early = random(amount + 1);
      if (early) service.acceptEvent({ eventId: 'early-' + i, providerReference: topup.providerReference,
        type: 'refunded', currency: 'NGN', amountMinor: early, occurredAt });
      const success = { eventId: 'success-' + i, providerReference: topup.providerReference,
        type: 'succeeded' as const, currency: 'NGN' as Currency, amountMinor: amount, occurredAt };
      service.acceptEvent(success); service.acceptEvent(success);
      await service.drain();
      credit(userId, BigInt(amount)); refund(userId, BigInt(early));
      topups.push({ userId, reference: topup.providerReference, refundable: amount - early });
    } else if (choice === 1) {
      const target = ids[(ids.indexOf(userId) + 1) % ids.length]!;
      const result = await service.transfer('model-' + i, { fromUserId: userId, toUserId: target,
        currency: 'NGN', amountMinor: amount });
      const m = expected.get(userId)!;
      if (m.available >= BigInt(amount)) {
        assert.equal(result.status, 201); m.available -= BigInt(amount); credit(target, BigInt(amount));
      } else assert.equal(result.status, 422);
    } else {
      const topup = topups[random(topups.length)]!;
      if (topup.refundable) {
        const partial = random(topup.refundable) + 1;
        const event = { eventId: 'refund-' + i, providerReference: topup.reference, type: 'refunded' as const,
          currency: 'NGN' as Currency, amountMinor: partial, occurredAt };
        service.acceptEvent(event); service.acceptEvent(event);
        await service.drain();
        refund(topup.userId, BigInt(partial)); topup.refundable -= partial;
      }
    }
    for (const id of ids) {
      const actual = service.wallet(id), m = expected.get(id)!;
      assert.equal(actual.balanceMinor, m.available.toString(), 'available at step ' + i + ' for ' + id);
      assert.equal(actual.debtMinor, m.debt.toString(), 'debt at step ' + i + ' for ' + id);
      assert.ok(m.available >= 0n && m.debt >= 0n);
    }
  }
});
