import { createHmac } from 'node:crypto';
import { createApp } from '../src/app.js';
import { WalletService } from '../src/service.js';

// Starts its own temporary loopback server. No real payment-provider connection.
const secret = 'demo-only-not-a-production-secret';
const service = new WalletService();
const server = createApp(service, secret).listen(0, '127.0.0.1');
await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const address = server.address();
if (!address || typeof address === 'string') throw new Error('No TCP address');
const url = 'http://127.0.0.1:' + address.port;
async function post(path: string, data: unknown, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const body = JSON.stringify(data);
  const response = await fetch(url + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body, signal: AbortSignal.timeout(5000) });
  const result: Record<string, unknown> = await response.json();
  if (!response.ok) throw new Error(response.status + ' ' + JSON.stringify(result));
  return result;
}
try {
  await post('/wallets', { userId: 'alice', currency: 'NGN' });
  await post('/wallets', { userId: 'bob', currency: 'NGN' });
  const a = await post('/topups', { userId: 'alice', currency: 'NGN', amountMinor: 10000 });
  const b = await post('/topups', { userId: 'bob', currency: 'NGN', amountMinor: 2000 });
  for (const topup of [a, b]) {
    const event = { eventId: topup['id'], providerReference: topup['providerReference'],
      type: 'succeeded', currency: 'NGN', amountMinor: topup['amountMinor'], occurredAt: '2026-12-07T09:00:00Z' };
    const signature = createHmac('sha256', secret).update(JSON.stringify(event)).digest('hex');
    await post('/webhooks/provider', event, { 'X-Provider-Signature': signature });
  }
  await service.drain();
  const transfer = await post('/transfers', { fromUserId: 'alice', toUserId: 'bob',
    currency: 'NGN', amountMinor: 3000 }, { 'Idempotency-Key': 'demo-transfer' });
  const report = await post('/reconciliation', { date: '2026-12-07', payments: [
    { providerReference: a['providerReference'], amountMinor: 9999, currency: 'NGN' },
    { providerReference: 'provider-only-reference', amountMinor: 100, currency: 'NGN' },
  ] });
  console.log(JSON.stringify({ transfer, alice: service.wallet('alice'), bob: service.wallet('bob'),
    ledger: service.ledger(), reconciliation: report }, null, 2));
} finally {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
