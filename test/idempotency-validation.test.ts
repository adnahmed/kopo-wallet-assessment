import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { WalletService } from '../src/service.js';
import { createApp } from '../src/app.js';

test('a reserved key with ANY changed parsed body conflicts before body validation', async () => {
  const service = new WalletService();
  service.createWallet('alice', 'NGN');
  service.createWallet('bob', 'NGN');
  const api = request(createApp(service, 'test-only-not-a-real-secret'));
  const body = { fromUserId: 'alice', toUserId: 'bob', amountMinor: 10, currency: 'NGN' };
  const first = await api.post('/transfers').set('Idempotency-Key', 'reserved-key').send(body);
  assert.equal(first.status, 422);
  for (const changed of [{ ...body, amountMinor: -1 }, { ...body, currency: 'EUR' },
    { ...body, unexpected: true }, { fromUserId: 'alice' }, ['not-a-transfer']]) {
    const result = await api.post('/transfers').set('Idempotency-Key', 'reserved-key').send(changed);
    assert.equal(result.status, 409, 'A different body under a reserved key must conflict');
    assert.equal(result.body.error.code, 'IDEMPOTENCY_CONFLICT');
  }
  assert.equal((await api.post('/transfers').set('Idempotency-Key', 'reserved-key').send(body)).text, first.text);
  assert.equal((await api.post('/transfers').set('Idempotency-Key', 'new-key')
    .send({ ...body, amountMinor: -1 })).status, 400);
  assert.equal(service.ledger().length, 0);
});
