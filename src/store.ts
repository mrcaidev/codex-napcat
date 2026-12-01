import { DatabaseSync } from 'node:sqlite';
import type { Message, Saved } from './messages.ts';

type Thread = { thread: string | null; cursor: number; floor: number };
type Row = { seq: number; payload: string };

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY, session TEXT NOT NULL, id TEXT NOT NULL,
        own INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE (session, id)
      );
      CREATE INDEX IF NOT EXISTS message_context ON messages (session, own, seq);
      CREATE TABLE IF NOT EXISTS threads (
        key TEXT PRIMARY KEY, thread TEXT, cursor INTEGER NOT NULL, floor INTEGER NOT NULL
      );
    `);
  }

  put(message: Message): Saved | undefined {
    const result = this.db.prepare(
      'INSERT OR IGNORE INTO messages (session,id,own,payload) VALUES (?,?,?,?)',
    ).run(message.session, message.id, +message.self, JSON.stringify(message));
    if (result.changes) return { ...message, seq: Number(result.lastInsertRowid) };
  }

  updateOutbound(message: Message) {
    this.db.prepare('UPDATE messages SET payload = ? WHERE session = ? AND id = ? AND own = 1')
      .run(JSON.stringify(message), message.session, message.id);
  }

  find(session: string, id: string): Saved | undefined {
    const row = this.db.prepare('SELECT seq,payload FROM messages WHERE session = ? AND id = ?')
      .get(session, id) as Row | undefined;
    return row && this.decode(row);
  }

  context(session: string, cursor: number, end: number, limit: number) {
    const filters = "FROM messages WHERE session = ? AND own = 0 AND coalesce(json_extract(payload, '$.control'), 0) = 0 AND seq > ? AND seq <= ?";
    const count = Number(this.db.prepare('SELECT count(*) AS total ' + filters)
      .get(session, cursor, end)?.total);
    const rows = this.db.prepare('SELECT seq,payload ' + filters + ' ORDER BY seq DESC LIMIT ?')
      .all(session, cursor, end, limit) as Row[];
    return { rows: rows.reverse().map(row => this.decode(row)), count };
  }

  private decode(row: Row): Saved {
    return { ...JSON.parse(row.payload), seq: row.seq };
  }

  get(key: string): Thread {
    return this.db.prepare('SELECT thread,cursor,floor FROM threads WHERE key = ?').get(key) as
      Thread | undefined ?? { thread: null, cursor: 0, floor: 0 };
  }

  timeAt(session: string, seq: number) {
    const row = this.db.prepare("SELECT json_extract(payload, '$.time') AS time FROM messages WHERE session = ? AND seq = ?")
      .get(session, seq);
    return Number(row?.time ?? Infinity);
  }

  latest(session: string) {
    return Number(this.db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session = ?')
      .get(session)?.seq);
  }

  reset(key: string, through: number) {
    this.db.prepare(`INSERT INTO threads VALUES (?,NULL,?,?)
      ON CONFLICT(key) DO UPDATE SET thread=NULL,cursor=excluded.cursor,floor=excluded.floor`)
      .run(key, through, through);
  }

  advance(key: string, thread: string, cursor: number) {
    this.db.prepare(`INSERT INTO threads VALUES (?,?,?,0)
      ON CONFLICT(key) DO UPDATE SET thread=excluded.thread,cursor=excluded.cursor`)
      .run(key, thread, cursor);
  }

  close() { this.db.close(); }
}
