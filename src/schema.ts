import { z } from 'zod';

export const currencySchema = z.enum(['NGN', 'USD']);
export const minorSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
export const walletSchema = z.object({ userId: idSchema, currency: currencySchema }).strict();
export const transferSchema = z.object({
  fromUserId: idSchema, toUserId: idSchema, amountMinor: minorSchema, currency: currencySchema,
}).strict();
export const topupSchema = z.object({
  userId: idSchema, amountMinor: minorSchema, currency: currencySchema,
}).strict();
export const eventSchema = z.object({
  eventId: idSchema,
  providerReference: idSchema,
  type: z.enum(['succeeded', 'refunded']),
  amountMinor: minorSchema,
  currency: currencySchema,
  occurredAt: z.iso.datetime({ offset: true }).refine(x => Number.isFinite(Date.parse(x)), 'Invalid time'),
}).strict();
const paymentSchema = z.object({
  providerReference: idSchema, amountMinor: minorSchema, currency: currencySchema,
}).strict();
export const reportSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(x => {
    const d = new Date(x + 'T00:00:00Z');
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === x;
  }, 'Invalid UTC date'),
  payments: z.array(paymentSchema).max(5000).refine(rows =>
    new Set(rows.map(x => x.providerReference)).size === rows.length, 'Duplicate provider reference'),
}).strict();

export type Currency = z.infer<typeof currencySchema>;
export type TransferInput = z.infer<typeof transferSchema>;
export type TopupInput = z.infer<typeof topupSchema>;
export type ProviderEvent = z.infer<typeof eventSchema>;
export type Report = z.infer<typeof reportSchema>;
