import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createApp } from '../src/app.js';
import { WalletService } from '../src/service.js';

const exec = promisify(execFile);
test('reconciliation CLI reads the sample JSON and queries the running in-memory store', async () => {
  const service = new WalletService();
  const server = createApp(service, 'cli-test-only-secret').listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve); server.once('error', reject);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address');
  try {
    const result = await exec(process.execPath, ['--import', 'tsx', 'scripts/reconcile.ts',
      'examples/provider-report.json', 'http://127.0.0.1:' + address.port], { timeout: 10000 });
    const output = JSON.parse(result.stdout);
    assert.equal(output.providerOnly.length, 2);
    assert.deepEqual(output.internalOnly, []);
    assert.deepEqual(output.amountMismatches, []);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
test('CLI refuses to send a report to an arbitrary remote URL', async () => {
  await assert.rejects(exec(process.execPath, ['--import', 'tsx', 'scripts/reconcile.ts',
    'examples/provider-report.json', 'https://example.com'], { timeout: 10000 }), /loopback/);
});
