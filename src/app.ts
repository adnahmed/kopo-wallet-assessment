import express, { type ErrorRequestHandler } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DomainError, WalletService } from './service.js';
import { walletSchema, transferSchema, topupSchema, eventSchema, reportSchema } from './schema.js';

export function createApp(service: WalletService, webhookSecret: string) {
  if (webhookSecret.length < 16) throw new Error('Use a webhook secret of at least 16 characters');
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  // Must precede express.json(): the signature is over exact bytes, not re-serialized JSON.
  app.post('/webhooks/provider', express.raw({ type: 'application/json', limit: '64kb', inflate: false }), (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new DomainError(415, 'JSON_REQUIRED');
    const signature = req.get('X-Provider-Signature') ?? '';
    const expected = createHmac('sha256', webhookSecret).update(req.body).digest();
    if (!/^[a-fA-F0-9]{64}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature, 'hex'), expected))
      throw new DomainError(401, 'INVALID_SIGNATURE');
    const event = eventSchema.parse(JSON.parse(req.body.toString('utf8')));
    res.status(202).json(service.acceptEvent(event));
  });
  app.use(express.json({ limit: '64kb', strict: true }));
  app.get('/health', (_req, res) => res.json({ status: 'ok', store: 'single-process-in-memory' }));
  app.post('/wallets', (req, res) => {
    const body = walletSchema.parse(req.body);
    res.status(201).json(service.createWallet(body.userId, body.currency));
  });
  app.get('/wallets/:userId', (req, res) => res.json(service.wallet(req.params.userId)));
  app.get('/ledger', (_req, res) => res.json({ entries: service.ledger() }));
  app.post('/transfers', async (req, res) => {
    const key = req.get('Idempotency-Key');
    if (!key || !/^[\x21-\x7E]{1,120}$/.test(key)) throw new DomainError(400, 'IDEMPOTENCY_KEY_REQUIRED');
    const result = await (service.replayTransfer(key, req.body)
      ?? service.transfer(key, transferSchema.parse(req.body)));
    res.status(result.status).json(result.body);
  });
  app.post('/topups', (req, res) => res.status(201).json(service.createTopup(topupSchema.parse(req.body))));
  app.get('/topups/:id', (req, res) => res.json(service.topup(req.params.id)));
  app.get('/webhook-events/:id', (req, res) => res.json(service.event(req.params.id)));
  app.post('/reconciliation', (req, res) => res.json(service.reconcile(reportSchema.parse(req.body))));
  app.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND' } }));
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof DomainError) {
      res.status(error.status).json({ error: { code: error.code } });
    } else if (error instanceof z.ZodError) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', issues: error.issues.map(x =>
        ({ path: x.path.join('.'), message: x.message })) } });
    } else if (error instanceof SyntaxError) {
      res.status(400).json({ error: { code: 'INVALID_JSON' } });
    } else if (typeof error === 'object' && error !== null && 'status' in error &&
        (error.status === 413 || error.status === 415)) {
      res.status(error.status).json({ error: { code: error.status === 413 ? 'BODY_TOO_LARGE' : 'UNSUPPORTED_ENCODING' } });
    } else {
      console.error('Unhandled request error', error);
      res.status(500).json({ error: { code: 'INTERNAL_ERROR' } });
    }
  };
  app.use(errors);
  return app;
}
