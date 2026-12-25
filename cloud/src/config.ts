import path from 'path';

function bytes(value: string): number {
  const match = value.trim().match(/^(\d+)\s*(gb|mb|kb|b)?$/i);
  if (!match) throw new Error(`Invalid size: ${value}`);
  const unit = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[(match[2] || 'b').toLowerCase()]!;
  return parseInt(match[1], 10) * unit;
}

export type SignupMode = 'first' | 'open' | 'closed';

export interface Config {
  port: number;
  host: string;
  publicUrl: string;
  dataDir: string;
  /**
   * first: the first person to sign up owns the server, then sign-up closes.
   * Has to be asked for: a version 1 server that updated itself at night has no
   * account either, and must not go to whoever finds it first.
   */
  signups: SignupMode;
  trustProxy: boolean;
  maxAccountBytes: number;
  maxItemBytes: number;
  historyDays: number;
  mail: { apiKey: string; from: string } | null;
  stripe: { secretKey: string; webhookSecret: string; priceId: string; trialDays: number } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = parseInt(env.PORT || '3800', 10);
  const signups = (env.SIGNUPS || 'closed') as SignupMode;
  if (!['first', 'open', 'closed'].includes(signups)) throw new Error(`Invalid SIGNUPS: ${signups}`);
  const stripeParts = [env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET, env.STRIPE_PRICE_ID];
  // Half a billing setup would either lock every account out or never charge.
  if (stripeParts.some(Boolean) && !stripeParts.every(Boolean)) {
    throw new Error('Billing needs STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and STRIPE_PRICE_ID together');
  }
  return {
    port,
    host: env.HOST || '0.0.0.0',
    publicUrl: (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
    dataDir: env.DATA_DIR || path.resolve(__dirname, '..', 'data'),
    signups,
    trustProxy: env.TRUST_PROXY === 'true',
    maxAccountBytes: bytes(env.MAX_ACCOUNT_SIZE || '200mb'),
    maxItemBytes: bytes(env.MAX_ITEM_SIZE || '8mb'),
    historyDays: parseInt(env.HISTORY_DAYS || '30', 10),
    mail: env.RESEND_API_KEY && env.MAIL_FROM ? { apiKey: env.RESEND_API_KEY, from: env.MAIL_FROM } : null,
    stripe: stripeParts.every(Boolean) ? {
      secretKey: env.STRIPE_SECRET_KEY!,
      webhookSecret: env.STRIPE_WEBHOOK_SECRET!,
      priceId: env.STRIPE_PRICE_ID!,
      trialDays: parseInt(env.TRIAL_DAYS || '14', 10),
    } : null,
  };
}
