import { Config } from './config';
import { Db, transaction } from './db';
import { HttpError } from './errors';

export interface Item { id: string; rev: number; blob: string; updatedAt: number; deviceId: string | null }
export interface Write { id: string; baseRev: number; blob: string; archiveOnly?: boolean; forget?: boolean }
export type WriteResult = { id: string; ok: true; rev: number } | { id: string; ok: false; current: Item | null };

const PAGE = 500;
/** What a deletion weighs at most: a sealed name and nothing in it. */
const SMALL = 1024;
const PAGE_BYTES = 16 * 1024 * 1024;
const toItem = (row: any): Item => ({ id: row.id, rev: row.rev, blob: row.blob, updatedAt: row.updated_at, deviceId: row.device_id });

/**
 * One row per synced thing, each an opaque blob. A write names the revision it
 * was made from: a stale one is refused with the current row and the device
 * decides. Whatever a write replaces stays in `history` for a while, which is
 * what lets sync settle a disagreement without ever asking the user first.
 */
export class Items {
  constructor(private db: Db, private config: Config, private now: () => number = Date.now) {}

  since(accountId: string, cursor: number): { items: Item[]; cursor: number; more: boolean; head: number } {
    // `head` lets a device notice that this server was restored from a backup.
    const { seq: head } = this.db.prepare('SELECT seq FROM accounts WHERE id = ?').get(accountId) as any;
    const rows = this.db.prepare('SELECT * FROM items WHERE account_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(accountId, cursor, PAGE + 1) as any[];
    const page: any[] = [];
    let size = 0;
    for (const row of rows.slice(0, PAGE)) {
      size += row.blob.length;
      if (page.length && size > PAGE_BYTES) break;
      page.push(row);
    }
    return { items: page.map(toItem), cursor: page.length ? page[page.length - 1].seq : cursor, more: page.length < rows.length, head };
  }

  usage(accountId: string): number {
    const live = this.db.prepare('SELECT COALESCE(SUM(LENGTH(blob)), 0) AS n FROM items WHERE account_id = ?').get(accountId) as any;
    const old = this.db.prepare('SELECT COALESCE(SUM(LENGTH(blob)), 0) AS n FROM history WHERE account_id = ?').get(accountId) as any;
    return live.n + old.n;
  }

  write(accountId: string, deviceId: string, writes: unknown): { results: WriteResult[]; cursor: number; changed: boolean } {
    if (!Array.isArray(writes) || writes.length > PAGE) throw new HttpError(400, 'items', `Send between 1 and ${PAGE} items.`);
    let incoming = 0, content = false;
    for (const item of writes as Write[]) {
      if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(item.id)) throw new HttpError(400, 'items', 'Invalid item id.');
      if (!Number.isInteger(item.baseRev) || item.baseRev < 0) throw new HttpError(400, 'items', 'Invalid base revision.');
      if (typeof item.blob !== 'string' || !item.blob) throw new HttpError(400, 'items', 'Invalid item content.');
      const size = item.blob.length;
      if (size > SMALL) content = true;
      if (size > this.config.maxItemBytes) throw new HttpError(413, 'too-large', 'One item is too large to sync.');
      incoming += size;
    }
    const now = this.now();
    return transaction(this.db, () => {
      // Deleting must keep working on a full account: it is the way out. A
      // deletion is sealed like the rest, so only its size tells it apart.
      const room = this.config.maxAccountBytes * (content ? 1 : 1.05);
      if (this.usage(accountId) + incoming > room) throw new HttpError(413, 'quota', 'This account has no space left.');
      const account = this.db.prepare('SELECT seq FROM accounts WHERE id = ?').get(accountId) as any;
      let seq: number = account.seq, changed = false;
      const read = this.db.prepare('SELECT * FROM items WHERE account_id = ? AND id = ?');
      const archive = this.db.prepare('INSERT INTO history (account_id, id, blob, device_id, written_at, replaced_at) VALUES (?, ?, ?, ?, ?, ?)');
      const put = this.db.prepare(`INSERT INTO items (account_id, id, rev, seq, blob, device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET rev = excluded.rev, seq = excluded.seq, blob = excluded.blob, device_id = excluded.device_id, updated_at = excluded.updated_at`);
      const results = (writes as Write[]).map((item): WriteResult => {
        const row = read.get(accountId, item.id) as any;
        if (item.archiveOnly) {
          archive.run(accountId, item.id, item.blob, deviceId, now, now);
          return { id: item.id, ok: true, rev: row?.rev || 0 };
        }
        if ((row?.rev || 0) !== item.baseRev) return { id: item.id, ok: false, current: row ? toItem(row) : null };
        // `forget`: a counter rewritten every few minutes has no past worth keeping.
        if (row && !item.forget) archive.run(accountId, item.id, row.blob, row.device_id, row.updated_at, now);
        put.run(accountId, item.id, item.baseRev + 1, ++seq, item.blob, deviceId, now);
        changed = true;
        return { id: item.id, ok: true, rev: item.baseRev + 1 };
      });
      this.db.prepare('UPDATE accounts SET seq = ? WHERE id = ?').run(seq, accountId);
      return { results, cursor: seq, changed };
    });
  }

  history(accountId: string, limit = 200): Array<{ n: number; id: string; blob: string; deviceId: string | null; writtenAt: number; replacedAt: number }> {
    return (this.db.prepare('SELECT * FROM history WHERE account_id = ? ORDER BY n DESC LIMIT ?').all(accountId, limit) as any[])
      .map(row => ({ n: row.n, id: row.id, blob: row.blob, deviceId: row.device_id, writtenAt: row.written_at, replacedAt: row.replaced_at }));
  }

  prune(): void { this.db.prepare('DELETE FROM history WHERE replaced_at < ?').run(this.now() - this.config.historyDays * 86_400_000); }
}
