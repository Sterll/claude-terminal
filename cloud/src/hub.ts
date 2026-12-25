import { IncomingMessage, Server } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { Account, Accounts, Device } from './accounts';

const AUTH_TIMEOUT = 10_000;
const HEARTBEAT = 30_000;
const MAX_FRAME = 12 * 1024 * 1024;
const MAX_BUFFERED = 32 * 1024 * 1024;

interface Client { ws: WebSocket; device: Device; alive: boolean; link: number }

/**
 * The live half: passes sealed frames between the devices of one account, and
 * tells them when something synced. It stamps who a frame is from, and reads
 * nothing else in it.
 *
 * The token travels in the first frame rather than in the URL, because URLs
 * end up in the access logs of every proxy on the way.
 */
export class Hub {
  private wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  private rooms = new Map<string, Map<string, Client>>();
  private timer: NodeJS.Timeout;
  private links = 0;

  constructor(server: Server, private accounts: Accounts, private isActive: (account: Account) => boolean) {
    // `/relay` is the path version 1 used, and the only one existing proxies let
    // a WebSocket through on.
    server.on('upgrade', (req: IncomingMessage, socket, head) => {
      if ((req.url || '').split('?')[0] !== '/relay') { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws));
    });
    this.timer = setInterval(() => this.beat(), HEARTBEAT);
    this.timer.unref();
  }

  private accept(ws: WebSocket): void {
    let client: Client | null = null;
    const deadline = setTimeout(() => ws.close(4401, 'Sign in first'), AUTH_TIMEOUT);
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => { if (client) client.alive = true; });
    ws.on('close', () => { clearTimeout(deadline); if (client) this.drop(client); });
    ws.on('message', raw => {
      let frame: any;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      if (client) { this.route(client, frame); return; }
      const auth = frame?.t === 'auth' ? this.accounts.authenticate(frame.token) : null;
      if (!auth) { ws.close(4401, 'Unknown device'); return; }
      if (!this.isActive(auth.account)) { ws.close(4402, 'Subscription needed'); return; }
      clearTimeout(deadline);
      client = { ws, device: auth.device, alive: true, link: ++this.links };
      this.join(client);
    });
  }

  private room(accountId: string): Map<string, Client> { return this.rooms.get(accountId) || new Map(); }

  private join(client: Client): void {
    const { account_id: accountId, id } = client.device;
    const room = this.room(accountId);
    // One live socket per device: a phone that lost its network reconnects long
    // before the server notices the old socket is dead.
    room.get(id)?.ws.close(4409, 'Connected elsewhere');
    room.set(id, client);
    this.rooms.set(accountId, room);
    this.send(client, { t: 'ready', deviceId: id });
    this.presence(accountId);
  }

  private drop(client: Client): void {
    const { account_id: accountId, id } = client.device;
    const room = this.rooms.get(accountId);
    if (room?.get(id) !== client) return;
    room.delete(id);
    if (!room.size) this.rooms.delete(accountId);
    else this.presence(accountId);
  }

  private presence(accountId: string): void {
    const room = this.room(accountId);
    // `link` tells the others that a device came back on a new connection.
    const online = [...room.values()].map(({ device, link }) => ({ id: device.id, name: device.name, kind: device.kind, platform: device.platform, link }));
    for (const client of room.values()) this.send(client, { t: 'online', devices: online });
  }

  private route(from: Client, frame: any): void {
    if (frame?.t === 'ping') { this.send(from, { t: 'pong' }); return; }
    if (frame?.t !== 'msg' || typeof frame.data !== 'string') return;
    const out = { t: 'msg', from: from.device.id, to: typeof frame.to === 'string' ? frame.to : null, data: frame.data };
    const room = this.room(from.device.account_id);
    if (out.to) { const target = room.get(out.to); if (target) this.send(target, out); return; }
    // A broadcast only goes from a computer to phones: a phone always names the
    // computer it talks to, or one tap would run on every machine at once.
    if (from.device.kind !== 'desktop') return;
    for (const client of room.values()) if (client.device.kind === 'phone') this.send(client, out);
  }

  private send(client: Client, frame: object): void {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    // A stalled phone must not grow the server's memory: it reconnects and
    // gets the whole state again.
    if (client.ws.bufferedAmount > MAX_BUFFERED) { client.ws.terminate(); return; }
    client.ws.send(JSON.stringify(frame));
  }

  private beat(): void {
    for (const room of this.rooms.values()) for (const client of room.values()) {
      if (!client.alive) { client.ws.terminate(); continue; }
      client.alive = false;
      client.ws.ping();
    }
  }

  notifySync(accountId: string, cursor: number, exceptDevice: string): void {
    for (const client of this.room(accountId).values()) if (client.device.id !== exceptDevice) this.send(client, { t: 'sync', cursor });
  }

  /** How many computers it reached. */
  hook(accountId: string, workflowId: string, payload: unknown): number {
    let reached = 0;
    for (const client of this.room(accountId).values()) if (client.device.kind === 'desktop') { this.send(client, { t: 'hook', workflowId, payload }); reached++; }
    return reached;
  }

  kick(accountId: string, deviceId?: string): void {
    for (const client of this.room(accountId).values()) if (!deviceId || client.device.id === deviceId) client.ws.close(4401, 'Device removed');
  }

  stats(): { accounts: number; devices: number } {
    return { accounts: this.rooms.size, devices: [...this.rooms.values()].reduce((n, room) => n + room.size, 0) };
  }

  close(): void {
    clearInterval(this.timer);
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }
}
