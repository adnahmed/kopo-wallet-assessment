import { randomUUID } from 'node:crypto';
import type { Currency, ProviderEvent, Report, TopupInput, TransferInput } from './schema.js';

export class DomainError extends Error {
  constructor(public readonly status: number, public readonly code: string) { super(code); }
}
interface Wallet { userId: string; currency: Currency }
interface Entry {
  id: string; debitAccount: string; creditAccount: string; amountMinor: string;
  currency: Currency; reference: string; kind: string; postedAt: string;
}
interface Topup extends TopupInput {
  id: string; providerReference: string; settledAt: string | null; refundedMinor: bigint;
}
interface Outcome { status: number; body: Readonly<Record<string, unknown>> }
interface InboxItem {
  event: Readonly<ProviderEvent>; fingerprint: string;
  status: 'queued' | 'processed' | 'quarantined'; error: string | null; completion: Promise<void>;
}

/** All state-changing money operations execute synchronously inside this queue.
 * No await or external I/O is allowed between balance checks and journal append.
 * This is a ONE process, ONE store guarantee, not a distributed lock. */
class SerialExecutor {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(work: () => T): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export class WalletService {
  private readonly wallets = new Map<string, Readonly<Wallet>>();
  private readonly journal: Readonly<Entry>[] = [];
  private readonly topups = new Map<string, Topup>();
  private readonly refs = new Map<string, string>();
  private readonly retries = new Map<string, { fingerprint: string; response: Promise<Outcome> }>();
  private readonly inbox = new Map<string, InboxItem>();
  private readonly executor = new SerialExecutor();

  createWallet(userId: string, currency: Currency) {
    if (this.wallets.has(userId)) throw new DomainError(409, 'WALLET_EXISTS');
    this.wallets.set(userId, Object.freeze({ userId, currency }));
    return this.wallet(userId);
  }
  private requireWallet(userId: string): Readonly<Wallet> {
    const wallet = this.wallets.get(userId);
    if (!wallet) throw new DomainError(404, 'WALLET_NOT_FOUND');
    return wallet;
  }
  private account(userId: string) { return 'wallet:' + userId; }
  private debtAccount(userId: string) { return 'receivable:' + userId; }
  private balance(account: string, debitNormal: boolean, pending: readonly Entry[] = []): bigint {
    let creditNet = 0n;
    for (const entry of [...this.journal, ...pending]) {
      if (entry.creditAccount === account) creditNet += BigInt(entry.amountMinor);
      if (entry.debitAccount === account) creditNet -= BigInt(entry.amountMinor);
    }
    return debitNormal ? -creditNet : creditNet;
  }
  wallet(userId: string) {
    const wallet = this.requireWallet(userId);
    return { ...wallet, balanceMinor: this.balance(this.account(userId), false).toString(),
      debtMinor: this.balance(this.debtAccount(userId), true).toString() };
  }
  ledger(): Entry[] { return this.journal.map(entry => ({ ...entry })); }
  private entry(debitAccount: string, creditAccount: string, amount: bigint,
    currency: Currency, reference: string, kind: string): Entry {
    return { id: randomUUID(), debitAccount, creditAccount, amountMinor: amount.toString(),
      currency, reference, kind, postedAt: new Date().toISOString() };
  }
  private append(entries: Entry[]): void {
    // Validate the whole batch BEFORE touching the journal.
    for (const entry of entries) {
      if (BigInt(entry.amountMinor) <= 0n || entry.debitAccount === entry.creditAccount)
        throw new Error('Invalid journal entry');
      for (const [userId, wallet] of this.wallets) {
        if ([entry.debitAccount, entry.creditAccount].some(a =>
          a === this.account(userId) || a === this.debtAccount(userId)) && wallet.currency !== entry.currency)
          throw new Error('Cross-currency journal entry');
      }
    }
    for (const userId of this.wallets.keys()) {
      if (this.balance(this.account(userId), false, entries) < 0n ||
          this.balance(this.debtAccount(userId), true, entries) < 0n)
        throw new Error('Journal would violate nonnegative account invariant');
    }
    this.journal.push(...entries.map(entry => Object.freeze({ ...entry })));
  }
  private credit(userId: string, source: string, amount: bigint, currency: Currency,
    reference: string, kind: string, entries: Entry[]) {
    const debt = this.balance(this.debtAccount(userId), true, entries);
    const repayment = amount < debt ? amount : debt;
    if (repayment > 0n) entries.push(this.entry(source, this.debtAccount(userId), repayment, currency, reference, kind));
    if (amount > repayment) entries.push(this.entry(source, this.account(userId), amount - repayment, currency, reference, kind));
  }
  private refund(userId: string, amount: bigint, currency: Currency, reference: string, entries: Entry[]) {
    const available = this.balance(this.account(userId), false, entries);
    const recovered = amount < available ? amount : available;
    const settlement = 'provider-clearing:' + currency;
    if (recovered > 0n) entries.push(this.entry(this.account(userId), settlement, recovered, currency, reference, 'refund'));
    if (amount > recovered) entries.push(this.entry(this.debtAccount(userId), settlement, amount - recovered, currency, reference, 'refund-debt'));
  }

  /** Existing keys are checked before schema validation, so any changed parsed
   * body conflicts rather than accidentally returning a validation error. */
  replayTransfer(key: string, input: unknown): Promise<Outcome> | undefined {
    const previous = this.retries.get(key);
    if (!previous) return undefined;
    const fields = input !== null && typeof input === 'object' && !Array.isArray(input)
      ? new Map<string, unknown>(Object.entries(input)) : new Map<string, unknown>();
    const fingerprint = JSON.stringify([fields.get('fromUserId'), fields.get('toUserId'),
      fields.get('amountMinor'), fields.get('currency')]);
    if (fields.size !== 4 || previous.fingerprint !== fingerprint) return Promise.resolve({
      status: 409, body: Object.freeze({ error: Object.freeze({ code: 'IDEMPOTENCY_CONFLICT' }) }),
    });
    return previous.response;
  }
  transfer(key: string, input: TransferInput): Promise<Outcome> {
    const previous = this.replayTransfer(key, input);
    if (previous) return previous;
    const payload = Object.freeze({ ...input });
    const fingerprint = JSON.stringify([payload.fromUserId, payload.toUserId, payload.amountMinor, payload.currency]);
    const response = this.executor.run((): Outcome => {
      try {
        const from = this.requireWallet(payload.fromUserId), to = this.requireWallet(payload.toUserId);
        if (from.userId === to.userId) throw new DomainError(400, 'SAME_WALLET');
        if (from.currency !== to.currency || from.currency !== payload.currency)
          throw new DomainError(422, 'CURRENCY_MISMATCH');
        const amount = BigInt(payload.amountMinor);
        if (this.balance(this.account(from.userId), false) < amount)
          throw new DomainError(422, 'INSUFFICIENT_FUNDS');
        const id = randomUUID(), entries: Entry[] = [];
        this.credit(to.userId, this.account(from.userId), amount, from.currency, id, 'transfer', entries);
        this.append(entries);
        return { status: 201, body: Object.freeze({ id, ...payload, status: 'completed' }) };
      } catch (error) {
        if (error instanceof DomainError) return { status: error.status,
          body: Object.freeze({ error: Object.freeze({ code: error.code }) }) };
        throw error;
      }
    });
    // Reserve BEFORE yielding. All simultaneous retries get this same promise.
    this.retries.set(key, { fingerprint, response });
    return response;
  }

  createTopup(input: TopupInput) {
    if (this.requireWallet(input.userId).currency !== input.currency)
      throw new DomainError(422, 'CURRENCY_MISMATCH');
    const id = randomUUID(), providerReference = 'testpay_' + randomUUID();
    this.topups.set(id, { ...input, id, providerReference, settledAt: null, refundedMinor: 0n });
    this.refs.set(providerReference, id);
    return this.topup(id);
  }
  topup(id: string) {
    const topup = this.topups.get(id);
    if (!topup) throw new DomainError(404, 'TOPUP_NOT_FOUND');
    const status = !topup.settledAt ? (topup.refundedMinor ? 'refund_pending' : 'pending')
      : topup.refundedMinor === BigInt(topup.amountMinor) ? 'refunded'
      : topup.refundedMinor > 0n ? 'partially_refunded' : 'succeeded';
    return { ...topup, refundedMinor: topup.refundedMinor.toString(), status };
  }
  acceptEvent(event: ProviderEvent) {
    const payload = Object.freeze({ eventId: event.eventId, providerReference: event.providerReference,
      type: event.type, amountMinor: event.amountMinor, currency: event.currency, occurredAt: event.occurredAt });
    const fingerprint = JSON.stringify(payload);
    const previous = this.inbox.get(payload.eventId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new DomainError(409, 'EVENT_CONFLICT');
      return { accepted: true, eventId: payload.eventId, duplicate: true };
    }
    let complete!: () => void;
    const completion = new Promise<void>(resolve => { complete = resolve; });
    const item: InboxItem = { event: payload, fingerprint, status: 'queued', error: null, completion };
    this.inbox.set(payload.eventId, item);
    // Acceptance is independent of processing; no provider/network I/O in this route.
    setImmediate(() => {
      void this.executor.run(() => {
        try {
          this.processEvent(payload);
          item.status = 'processed';
        } catch (error) {
          item.status = 'quarantined';
          item.error = error instanceof DomainError ? error.code : 'INTERNAL_PROCESSING_ERROR';
        } finally { complete(); }
      });
    });
    return { accepted: true, eventId: payload.eventId, duplicate: false };
  }
  private processEvent(event: ProviderEvent) {
    const id = this.refs.get(event.providerReference);
    const topup = id ? this.topups.get(id) : undefined;
    if (!topup) throw new DomainError(422, 'UNKNOWN_PROVIDER_REFERENCE');
    if (event.currency !== topup.currency) throw new DomainError(422, 'EVENT_CURRENCY_MISMATCH');
    const amount = BigInt(event.amountMinor), gross = BigInt(topup.amountMinor);
    const entries: Entry[] = [];
    if (event.type === 'succeeded') {
      if (amount !== gross) throw new DomainError(422, 'EVENT_AMOUNT_MISMATCH');
      if (topup.settledAt) return; // A separate event ID for the same success is harmless.
      this.credit(topup.userId, 'provider-clearing:' + topup.currency, gross, topup.currency, topup.id, 'topup', entries);
      if (topup.refundedMinor > 0n) this.refund(topup.userId, topup.refundedMinor, topup.currency, topup.id, entries);
      this.append(entries);
      topup.settledAt = new Date(event.occurredAt).toISOString();
    } else {
      if (topup.refundedMinor + amount > gross) throw new DomainError(422, 'EXCESS_REFUND');
      if (topup.settledAt) this.refund(topup.userId, amount, topup.currency, topup.id, entries);
      this.append(entries);
      topup.refundedMinor += amount;
    }
  }
  eventCount() { return this.inbox.size; }
  event(eventId: string) {
    const item = this.inbox.get(eventId);
    if (!item) throw new DomainError(404, 'EVENT_NOT_FOUND');
    return { eventId, status: item.status, error: item.error };
  }
  async drain(): Promise<void> {
    await Promise.all([...this.inbox.values()].map(x => x.completion));
  }
  reconcile(report: Report) {
    const internal = [...this.topups.values()]
      .filter(x => x.settledAt?.slice(0, 10) === report.date)
      .map(x => ({ providerReference: x.providerReference, amountMinor: x.amountMinor, currency: x.currency }));
    const ours = new Map(internal.map(x => [x.providerReference, x]));
    const theirs = new Map(report.payments.map(x => [x.providerReference, x]));
    return {
      date: report.date,
      providerOnly: report.payments.filter(x => !ours.has(x.providerReference)),
      internalOnly: internal.filter(x => !theirs.has(x.providerReference)),
      amountMismatches: internal.flatMap(x => {
        const provider = theirs.get(x.providerReference);
        return provider && (provider.amountMinor !== x.amountMinor || provider.currency !== x.currency)
          ? [{ providerReference: x.providerReference, internal: x, provider }] : [];
      }),
    };
  }
}
