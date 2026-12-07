import { createApp } from './app.js';
import { WalletService } from './service.js';

const secret = process.env['WEBHOOK_SECRET'];
if (!secret || secret.length < 16) throw new Error('Set WEBHOOK_SECRET (at least 16 characters)');
const port = Number(process.env['PORT'] ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
const service = new WalletService();
const server = createApp(service, secret).listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'listening', host: '127.0.0.1', port, store: 'in-memory' }));
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => { void service.drain().then(() => process.exit(0)); });
  });
}
