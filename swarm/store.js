// Every node keeps its own complete copy. Memory is the default, so a seized or
// restarted machine holds nothing and refills from its peers.
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { TTL, WORK } from './core.js';

export function openStore({ file = ':memory:', capacity = 20_000, bits = WORK, hidden = [] } = {}) {
  const db = new DatabaseSync(file);
  // Overwrite deleted text, and never write old pages to a journal file.
  db.exec(`PRAGMA secure_delete=ON; PRAGMA journal_mode=MEMORY; PRAGMA temp_store=MEMORY;
    CREATE TABLE IF NOT EXISTS meta (slot INTEGER PRIMARY KEY CHECK(slot=1), epoch TEXT NOT NULL, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS records (
      key TEXT PRIMARY KEY, at INTEGER NOT NULL, digest TEXT NOT NULL, work INTEGER NOT NULL,
      gone INTEGER NOT NULL, seq INTEGER UNIQUE, body TEXT,
      flagged INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS by_age ON records(at);
    CREATE INDEX IF NOT EXISTS by_work ON records(work, at);`);
  db.prepare('INSERT OR IGNORE INTO meta VALUES (1,?,0)').run(randomBytes(12).toString('hex'));
  const epoch = db.prepare('SELECT epoch FROM meta').get().epoch;
  const q = Object.fromEntries(Object.entries({
    get: 'SELECT * FROM records WHERE key=?',
    count: 'SELECT COUNT(*) AS n FROM records',
    readable: 'SELECT COUNT(*) AS n FROM records WHERE gone=0 AND hidden=0',
    insert: 'INSERT INTO records(key,at,digest,work,gone,body) VALUES (?,?,?,?,?,?)',
    replace: 'UPDATE records SET at=?,digest=?,work=?,gone=?,body=?,seq=NULL,flagged=0 WHERE key=?',
    weakest: 'SELECT key,work FROM records ORDER BY work, at LIMIT 1',
    remove: 'DELETE FROM records WHERE key=?',
    pending: 'SELECT key FROM records WHERE seq IS NULL AND hidden=0 ORDER BY key',
    number: 'UPDATE records SET seq=? WHERE key=?',
    seq: 'SELECT seq FROM meta',
    setSeq: 'UPDATE meta SET seq=?',
    log: 'SELECT seq,body FROM records WHERE seq>? AND hidden=0 AND at>? ORDER BY seq LIMIT ?',
    flag: 'UPDATE records SET flagged=1 WHERE key=? AND gone=0 AND hidden=0',
    flagged: 'SELECT body FROM records WHERE flagged=1 AND gone=0 AND hidden=0 ORDER BY at LIMIT 200',
    hide: 'UPDATE records SET hidden=1,body=NULL,flagged=0 WHERE key=? AND hidden=0',
    block: "INSERT OR IGNORE INTO records(key,at,digest,work,gone,hidden) VALUES (?,?,'',?,0,1)",
    hidden: 'SELECT key,at,work FROM records WHERE hidden=1',
    expire: 'DELETE FROM records WHERE at<=?'
  }).map(([name, sql]) => [name, db.prepare(sql)]));

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); db.exec('COMMIT'); return out; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // The required work rises as the store fills, so a flood prices itself out.
  function floor() {
    const used = q.count.get().n / capacity;
    return bits + (used < 0.5 ? 0 : Math.min(6, Math.floor((used - 0.5) * 10) + 1));
  }

  // Hidden posts must stay hidden after a restart, when peers offer them again.
  for (const { key, at, work } of hidden) q.block.run(key, at, work);

  return {
    epoch, floor, close: () => db.close(),
    size: () => q.count.get().n,
    readable: () => q.readable.get().n,   // without withdrawn and hidden posts

    // True when this exact record was already checked, or can change nothing.
    // Peers repeat each other, and checking the work again is slow.
    settled(record) {
      const old = typeof record?.key === 'string' && q.get.get(record.key);
      return Boolean(old && (old.hidden || (old.gone && !Object.hasOwn(record, 'gone')) ||
        old.body === JSON.stringify(record)));
    },

    // Takes the result of verifyRecord. The outcome never depends on arrival
    // order: a withdrawal wins, then the lower digest. All nodes converge.
    put({ record, key, at, digest, work, gone }) {
      return transaction(() => {
        const old = q.get.get(key);
        if (old) {
          if (old.hidden || (old.gone && (!gone || old.digest <= digest)) ||
              (!gone && old.digest <= digest)) return false;
          q.replace.run(at, digest, work, gone ? 1 : 0, JSON.stringify(record), key);
          return true;
        }
        if (work < floor()) return false;
        if (q.count.get().n >= capacity) {
          const weakest = q.weakest.get();
          if (weakest.work >= work) return false;
          q.remove.run(weakest.key);
        }
        q.insert.run(key, at, digest, work, gone ? 1 : 0, JSON.stringify(record));
        return true;
      });
    },

    // New records stay unlisted until the next batch, which is sorted by key.
    // The log therefore hides the order and exact time in which they arrived.
    release() {
      return transaction(() => {
        const rows = q.pending.all();
        let { seq } = q.seq.get();
        for (const { key } of rows) q.number.run(++seq, key);
        if (rows.length) q.setSeq.run(seq);
        return rows.length;
      });
    },

    log(after, now, limit = 500) {
      const rows = q.log.all(after, now - TTL, limit + 1);
      const page = rows.slice(0, limit);
      return {
        v: 5, epoch, next: page.at(-1)?.seq ?? after, more: rows.length > limit,
        floor: floor(), items: page.map(r => JSON.parse(r.body))
      };
    },

    flag: key => q.flag.run(key).changes > 0,
    flagged: () => q.flagged.all().map(r => JSON.parse(r.body)),
    // Hiding is local. The key stays, so the post cannot return from a peer.
    hide: key => q.hide.run(key).changes > 0,
    hidden: () => q.hidden.all().map(r => ({ ...r })),
    sweep: now => q.expire.run(now - TTL).changes
  };
}
