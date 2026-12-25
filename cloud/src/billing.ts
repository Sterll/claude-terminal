import crypto from 'crypto';
import { Account } from './accounts';
import { Config } from './config';
import { Db, transaction } from './db';
import { HttpError } from './errors';

export interface Plan { required: boolean; active: boolean; until: number | null; trial: boolean }

/**
 * Stripe, or nothing. Without the three STRIPE_* variables every account is
 * active for ever, which is what a self-hosted server and the beta run on.
 */
export class Billing {
  constructor(private db: Db, private config: Config, private now: () => number = Date.now, private request: typeof fetch = fetch) {}

  plan(account: Account): Plan {
    if (!this.config.stripe) return { required: false, active: true, until: null, trial: false };
    const trialEnd = account.created_at + this.config.stripe.trialDays * 86_400_000;
    const paid = account.paid_until || 0;
    const until = Math.max(paid, trialEnd);
    return { required: true, active: until > this.now(), until, trial: trialEnd > paid };
  }

  private async stripe(path: string, params: Record<string, string>): Promise<any> {
    if (!this.config.stripe) throw new HttpError(404, 'billing', 'This server is free to use.');
    const response = await this.request(`https://api.stripe.com/v1/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.config.stripe.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const body: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('[Billing] Stripe refused', path, body?.error?.message || response.status);
      throw new HttpError(502, 'billing', 'The payment page could not be opened. Try again later.');
    }
    return body;
  }

  /** The page to send the user to: the portal for a customer, a checkout otherwise. */
  async url(account: Account): Promise<string> {
    const back = `${this.config.publicUrl}/billing/done`;
    if (account.stripe_customer && (account.paid_until || 0) > this.now()) {
      return (await this.stripe('billing_portal/sessions', { customer: account.stripe_customer, return_url: back })).url;
    }
    return (await this.stripe('checkout/sessions', {
      mode: 'subscription',
      'line_items[0][price]': this.config.stripe!.priceId,
      'line_items[0][quantity]': '1',
      client_reference_id: account.id,
      'subscription_data[metadata][account]': account.id,
      ...(account.stripe_customer ? { customer: account.stripe_customer } : { customer_email: account.email }),
      success_url: back,
      cancel_url: back,
    })).url;
  }

  private verify(raw: Buffer, header: string): any {
    const parts = header.split(',').map(part => part.split('=', 2) as [string, string]);
    const timestamp = parts.find(([key]) => key === 't')?.[1] || '';
    const expected = crypto.createHmac('sha256', this.config.stripe!.webhookSecret).update(`${timestamp}.`).update(raw).digest();
    const signed = parts.filter(([key]) => key === 'v1').some(([, value]) => {
      const given = Buffer.from(value || '', 'hex');
      return given.length === expected.length && crypto.timingSafeEqual(given, expected);
    });
    if (!signed || Math.abs(this.now() / 1000 - Number(timestamp)) > 300) throw new HttpError(400, 'signature', 'Invalid signature.');
    return JSON.parse(raw.toString('utf8'));
  }

  handleWebhook(raw: Buffer, signature: unknown): void {
    if (!this.config.stripe) throw new HttpError(404, 'billing', 'Billing is off.');
    const event = this.verify(raw, String(signature || ''));
    if (!String(event.type).startsWith('customer.subscription.')) return;
    const subscription = event.data.object;
    const accountId = subscription.metadata?.account;
    if (!accountId) return;
    // Being set up, or never paid: it says nothing about what was paid before.
    if (['incomplete', 'incomplete_expired'].includes(subscription.status)) return;
    const end = subscription.current_period_end || subscription.items?.data?.[0]?.current_period_end || 0;
    const active = event.type !== 'customer.subscription.deleted' && ['active', 'trialing', 'past_due'].includes(subscription.status);
    // Stripe renews at the end of the period, not before it: the days of grace
    // are what keep a renewal that settles an hour late from cutting sync off.
    const paidUntil = active ? end * 1000 + 3 * 86_400_000 : 0;
    transaction(this.db, () => {
      if (!this.db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(accountId)) return;
      // Stripe sends events in any order, and an old subscription may end after
      // a new one began: each keeps its own date, and the furthest one counts.
      this.db.prepare(`INSERT INTO subscriptions (id, account_id, paid_until, event_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET paid_until = excluded.paid_until, event_at = excluded.event_at WHERE excluded.event_at >= subscriptions.event_at`)
        .run(String(subscription.id), accountId, paidUntil, Number(event.created) || 0);
      this.db.prepare('UPDATE accounts SET stripe_customer = ?, paid_until = (SELECT MAX(paid_until) FROM subscriptions WHERE account_id = accounts.id) WHERE id = ?').run(String(subscription.customer), accountId);
    });
  }
}
