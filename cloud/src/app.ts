import crypto from 'crypto';
import express, { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { Account, Accounts, Device } from './accounts';
import { Billing } from './billing';
import { Config } from './config';
import { openDb } from './db';
import { HttpError } from './errors';
import { Hub } from './hub';
import { Items } from './items';
import { createMailer, SendMail } from './mail';
import { connectPage, messagePage, resetPage, strings } from './pages';

export const PROTOCOL = 2;
const VERSION: string = require('../package.json').version;

interface Signed extends Request { account: Account; device: Device }
type Handler = (req: Signed, res: Response) => unknown;

/** Fixed windows, in memory: enough to make guessing passwords pointless. */
class Limiter {
  private windows = new Map<string, { count: number; until: number }>();
  constructor() { setInterval(() => { const now = Date.now(); for (const [key, w] of this.windows) if (w.until < now) this.windows.delete(key); }, 60_000).unref(); }
  hit(key: string, limit: number, ms: number): void {
    const now = Date.now();
    let window = this.windows.get(key);
    if (!window || window.until < now) this.windows.set(key, window = { count: 0, until: now + ms });
    if (++window.count > limit) throw new HttpError(429, 'slow-down', 'Too many attempts. Wait a few minutes and try again.');
  }
}

export interface Options { sendMail?: SendMail | null; request?: typeof fetch; now?: () => number }

export function createServer(config: Config, options: Options = {}) {
  const now = options.now || Date.now;
  const db = openDb(config.dataDir);
  const accounts = new Accounts(db, config, now);
  const items = new Items(db, config, now);
  const billing = new Billing(db, config, now, options.request);
  const sendMail = options.sendMail !== undefined ? options.sendMail : createMailer(config);
  const limiter = new Limiter();

  const app = express();
  app.disable('x-powered-by');
  // One proxy in front (Caddy, nginx, a tunnel). Trusting more would let a
  // client write its own address and dodge the limiter.
  if (config.trustProxy) app.set('trust proxy', 1);
  const server = http.createServer(app);
  const hub = new Hub(server, accounts, account => billing.plan(account).active);

  const wrap = (handler: (req: any, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve().then(() => handler(req, res)).catch(next);
  };

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  app.get('/health', (_req, res) => { res.json({ status: 'ok', app: 'claude-terminal', protocol: PROTOCOL, version: VERSION }); });

  app.post('/billing/webhook', express.raw({ type: '*/*', limit: '1mb' }), wrap((req, res) => {
    billing.handleWebhook(req.body, req.headers['stripe-signature']);
    res.json({ received: true });
  }));

  // Pages. No cookie anywhere: each form carries the password it needs, so
  // there is no session to steal and no cross-site request to forge.

  const page = express.Router();
  page.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  page.use(express.urlencoded({ extended: false, limit: '10kb' }));

  page.get('/connect', wrap((req, res) => {
    const s = strings(req.headers['accept-language']);
    limiter.hit(`code:${req.ip}`, 30, 60_000);
    const pending = accounts.pendingConnect(req.query.code);
    if (!pending) { res.status(410).send(messagePage(s, s.expired, s.expiredHint)); return; }
    const canCreate = accounts.signupsOpen();
    // A brand new server has nobody to sign in: go straight to the first account.
    const create = canCreate && (req.query.new === '1' || (config.signups === 'first' && req.query.have !== '1'));
    res.send(connectPage(s, { code: pending.user_code, name: pending.name, create, canCreate, canReset: !!sendMail, error: accounts.empty() && !canCreate ? s.noAccount : undefined }));
  }));

  page.post('/connect', wrap(async (req, res) => {
    const s = strings(req.headers['accept-language']);
    const { code, email, password, mode } = req.body;
    const pending = accounts.pendingConnect(code);
    if (!pending) { res.status(410).send(messagePage(s, s.expired, s.expiredHint)); return; }
    try {
      limiter.hit(`password:${req.ip}`, 10, 5 * 60_000);
      limiter.hit(`password:${String(email).trim().toLowerCase()}`, 20, 15 * 60_000);
      const account = mode === 'create' ? await accounts.signUp(email, password) : await accounts.signIn(email, password);
      if (!accounts.approveConnect(pending.user_code, account.id)) throw new HttpError(410, 'expired', s.expired);
      res.send(messagePage(s, s.done, s.doneHint));
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      res.status(error.status).send(connectPage(s, {
        code: pending.user_code, name: pending.name, create: mode === 'create', canCreate: accounts.signupsOpen(), canReset: !!sendMail,
        email: typeof email === 'string' ? email.slice(0, 254) : '', error: error.message,
      }));
    }
  }));

  page.get('/reset', (req, res) => {
    const s = strings(req.headers['accept-language']);
    if (!sendMail && !req.query.code) { res.send(messagePage(s, s.reset, s.noMail)); return; }
    res.send(resetPage(s, { code: typeof req.query.code === 'string' ? req.query.code : undefined }));
  });

  page.post('/reset', wrap(async (req, res) => {
    const s = strings(req.headers['accept-language']);
    limiter.hit(`reset:${req.ip}`, 5, 15 * 60_000);
    if (req.body.code) {
      try { await accounts.resetPassword(req.body.code, req.body.password); res.send(messagePage(s, s.resetDone, s.doneHint)); }
      catch (error) { if (!(error instanceof HttpError)) throw error; res.status(error.status).send(resetPage(s, { code: String(req.body.code), error: error.message })); }
      return;
    }
    const account = sendMail && typeof req.body.email === 'string' ? accounts.byEmail(req.body.email.trim().toLowerCase()) : undefined;
    // Answered the same way, and as fast, whether or not the address is known.
    if (account) sendMail!(account.email, s.reset, `${config.publicUrl}/reset?code=${accounts.createReset(account.id)}`).catch(error => console.error('[Mail]', error.message));
    res.send(messagePage(s, s.reset, s.resetSent));
  }));

  page.get('/billing/done', (req, res) => { const s = strings(req.headers['accept-language']); res.send(messagePage(s, s.paid, s.doneHint)); });
  app.use(['/connect', '/reset', '/billing/done'], (req, res, next) => { req.url = req.originalUrl; page(req, res, next); });

  // API

  const api = express.Router();
  api.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const json = express.json({ limit: '32mb' });
  const smallJson = express.json({ limit: '20kb' });

  // A phone lives on the live link alone. Its token opens nothing here: lost or
  // stolen, it can neither read what is synced, nor write it, nor let anyone in.
  const signed = (handler: Handler, { paid = false } = {}) => wrap((req, res) => {
    const found = accounts.authenticate(req.headers.authorization?.replace(/^Bearer /, ''));
    if (!found) throw new HttpError(401, 'signed-out', 'This device is no longer signed in.');
    limiter.hit(`api:${found.device.id}`, 600, 60_000);
    if (found.device.kind !== 'desktop') throw new HttpError(403, 'phone', 'Only a computer of the account can do this.');
    if (paid && !billing.plan(found.account).active) throw new HttpError(402, 'plan', 'The subscription has ended.');
    Object.assign(req, found);
    return handler(req as Signed, res);
  });

  const describe = (account: Account) => ({ id: account.id, email: account.email, keyId: account.key_id });

  api.post('/connect', smallJson, wrap((req, res) => {
    limiter.hit(`connect:${req.ip}`, 20, 5 * 60_000);
    const { deviceCode, userCode, expiresIn } = accounts.startConnect(req.body || {});
    res.json({ deviceCode, userCode, expiresIn, url: `${config.publicUrl}/connect?code=${userCode}` });
  }));
  api.post('/connect/finish', smallJson, wrap((req, res) => {
    limiter.hit(`finish:${req.ip}`, 120, 60_000);
    const done = accounts.finishConnect(req.body?.deviceCode);
    if (!done) { res.status(202).json({ pending: true }); return; }
    res.json({ token: done.token, deviceId: done.device.id, account: describe(done.account) });
  }));

  api.post('/pair', smallJson, signed((req, res) => {
    if (!req.account.key_id) throw new HttpError(409, 'key', 'This account has no encryption key yet.');
    res.json(accounts.createPairing(req.account.id));
  }));
  api.post('/pair/claim', smallJson, wrap((req, res) => {
    limiter.hit(`claim:${req.ip}`, 20, 5 * 60_000);
    const done = accounts.claimPairing(req.body?.code, req.body || {});
    res.json({ token: done.token, deviceId: done.device.id, account: describe(done.account) });
  }));

  api.get('/account', signed((req, res) => {
    res.json({
      ...describe(req.account),
      deviceId: req.device.id,
      plan: billing.plan(req.account),
      usage: { bytes: items.usage(req.account.id), max: config.maxAccountBytes },
      historyDays: config.historyDays,
      hookUrl: `${config.publicUrl}/hooks/${req.account.hook_token}`,
      devices: accounts.devices(req.account.id).map(d => ({ id: d.id, name: d.name, platform: d.platform, kind: d.kind, createdAt: d.created_at, seenAt: d.seen_at })),
    });
  }));
  api.put('/account/key', smallJson, signed((req, res) => { accounts.setKeyId(req.account.id, req.body?.keyId); res.json({ ok: true }); }));
  api.post('/account/delete', smallJson, signed(async (req, res) => {
    limiter.hit(`password:${req.account.id}`, 5, 15 * 60_000);
    await accounts.signIn(req.account.email, req.body?.password);
    if (req.account.stripe_customer && (req.account.paid_until || 0) > now()) throw new HttpError(409, 'subscribed', 'Cancel the subscription before deleting the account.');
    accounts.delete(req.account.id);
    hub.kick(req.account.id);
    res.json({ ok: true });
  }));
  api.delete('/devices/:id', signed((req, res) => {
    const id = String(req.params.id);
    if (!accounts.removeDevice(req.account.id, id)) throw new HttpError(404, 'device', 'That device is already gone.');
    hub.kick(req.account.id, id);
    res.json({ ok: true });
  }));
  api.post('/billing', smallJson, signed(async (req, res) => { res.json({ url: await billing.url(req.account) }); }));

  // Reading stays open after a subscription ends: the data is the user's.
  api.get('/items', signed((req, res) => {
    const since = Number(req.query.since || 0);
    if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'cursor', 'Invalid cursor.');
    res.json(items.since(req.account.id, since));
  }));
  api.post('/items', json, signed((req, res) => {
    const { changed, ...result } = items.write(req.account.id, req.device.id, req.body?.items);
    if (changed) hub.notifySync(req.account.id, result.cursor, req.device.id);
    res.json(result);
  }, { paid: true }));
  api.get('/history', signed((req, res) => { res.json({ versions: items.history(req.account.id) }); }));

  app.use('/v2', api);

  app.post('/hooks/:token/:workflow', express.json({ limit: '256kb' }), wrap((req, res) => {
    limiter.hit(`hook:${req.ip}`, 60, 60_000);
    const row = db.prepare('SELECT * FROM accounts WHERE hook_token = ?').get(String(req.params.token)) as unknown as Account | undefined;
    const workflow = String(req.params.workflow);
    if (!row || !/^[\w-]{1,100}$/.test(workflow)) throw new HttpError(404, 'hook', 'Unknown webhook.');
    if (!billing.plan(row).active) throw new HttpError(402, 'plan', 'The subscription has ended.');
    const reached = hub.hook(row.id, workflow, req.body ?? null);
    if (!reached) throw new HttpError(503, 'offline', 'No computer is online to run this workflow.');
    res.status(202).json({ ok: true, computers: reached });
  }));

  // What version 1 of the app and of the phone page still call.
  app.all(['/api', '/api/*'], (_req, res) => { res.status(410).json({ error: 'This server was updated. Update Claude Terminal, then sign in again.', code: 'upgrade' }); });

  const phone = [path.join(__dirname, '..', 'remote-ui'), path.join(__dirname, '..', '..', 'remote-ui')].find(dir => fs.existsSync(path.join(dir, 'index.html')));
  if (phone) app.use(express.static(phone, { setHeaders: res => { res.setHeader('Cache-Control', 'no-cache'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('X-Content-Type-Options', 'nosniff'); } }));

  app.use((_req, _res, next) => next(new HttpError(404, 'not-found', 'Not found.')));
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) { res.end(); return; }
    if (error instanceof HttpError) { res.status(error.status).json({ error: error.message, code: error.code }); return; }
    if (error?.type === 'entity.too.large') { res.status(413).json({ error: 'Request too large.', code: 'too-large' }); return; }
    if (error?.status === 400) { res.status(400).json({ error: 'Invalid request.', code: 'invalid' }); return; }
    const id = crypto.randomBytes(4).toString('hex');
    console.error(`[Server] ${id}`, error);
    res.status(500).json({ error: `Server error (${id}).`, code: 'server' });
  });

  items.prune();
  const pruning = setInterval(() => items.prune(), 6 * 3_600_000);
  pruning.unref();

  return {
    app, server, db, accounts, items, billing, hub,
    listen: (port = config.port, host = config.host) => new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve((server.address() as any).port));
    }),
    close: async () => { clearInterval(pruning); hub.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); },
  };
}
