import { timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { TTL, verifyEvent, validOrigin } from './protocol.js';
import { chooseSnapshot, verifySnapshot } from './snapshots.js';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function revision(value) {
  const n = Number(value);
  check(Number.isSafeInteger(n) && n >= 0, 'Invalid revision');
  return n;
}

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export async function openStore({ sqlite, postgres, origin, peers, mesh }) {
  const isPg = postgres != null;
  check(isPg !== (sqlite != null), 'Specify exactly one database');
  const location = isPg ? postgres : sqlite;
  check(typeof location === 'string' && location.length > 0, 'Invalid database location');
  check(validOrigin(origin), 'Invalid origin');
  // Revoking a peer stops displaying its posts even before the next sweep.
  const sources = peers === undefined ? null : [origin, ...peers];
  const placeholders = () => sources ? ' AND origin IN (' + sources.map(() => '?').join(',') + ')' : '';
  let allowed = placeholders();
  const fresh = mesh ? ' AND (origin=? OR origin IN (SELECT source FROM rb2_heads WHERE issued>? AND issued<=?))' : '';
  const filterArgs = now => [...(sources || []), ...(mesh ? [origin,now-120000,now] : [])];
  const db = isPg
    ? new (await import('pg')).Pool({ connectionString: postgres })
    : new DatabaseSync(sqlite);

  if (isPg) db.on('error', () => console.error('Idle database connection lost'));
  let tail = Promise.resolve();
  let closing;
  const serialize = fn => {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  };

  function run(fn, write = false, init = false) {
    if (closing) return Promise.reject(new Error('Store closed'));
    const execute = async () => {
      const client = isPg ? await db.connect() : db;
      let transaction = false;
      let broken = false;
      const query = async (sql, params = []) => {
        if (isPg) {
          let i = 0;
          return (await client.query(sql.replace(/\?/g, () => `$${++i}`), params)).rows;
        }
        return client.prepare(sql).all(...params);
      };
      try {
        if (write) {
          await query(isPg ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN IMMEDIATE');
          transaction = true;
          if (isPg && init) await query('SELECT pg_advisory_xact_lock(728104391)');
          if (isPg && !init) await query('SELECT slot FROM rb1_meta WHERE slot=1 FOR UPDATE');
        }
        const result = await fn(query);
        if (transaction) await query('COMMIT');
        return result;
      } catch (error) {
        if (transaction) {
          try { await query('ROLLBACK'); }
          catch (rollbackError) {
            broken = true;
            throw new AggregateError([error, rollbackError], 'Database rollback failed');
          }
        }
        throw error;
      } finally {
        if (isPg) client.release(broken);
      }
    };
    return isPg ? execute() : serialize(execute);
  }

  async function close() {
    closing ??= isPg ? db.end() : serialize(() => db.close());
    return closing;
  }

  try {
    if (!isPg) db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON');
    await run(async q => {
      await q(`CREATE TABLE IF NOT EXISTS rb1_meta (
        slot INTEGER PRIMARY KEY CHECK(slot=1), origin TEXT NOT NULL,
        rev BIGINT NOT NULL CHECK(rev>=0))`);
      await q(`INSERT INTO rb1_meta(slot,origin,rev) VALUES(1,?,0)
        ON CONFLICT(slot) DO NOTHING`, [origin]);
      const [meta] = await q('SELECT origin,rev FROM rb1_meta WHERE slot=1');
      check(meta?.origin === origin, 'Database origin mismatch');
      revision(meta.rev);
      await q(`CREATE TABLE IF NOT EXISTS rb1_cursors (
        origin TEXT PRIMARY KEY, rev BIGINT NOT NULL CHECK(rev>=0))`);
      await q(`CREATE TABLE IF NOT EXISTS rb1_events (
        id TEXT PRIMARY KEY, origin TEXT NOT NULL, seq BIGINT NOT NULL CHECK(seq>0),
        created BIGINT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('post','remove')),
        hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)),
        body TEXT NOT NULL, UNIQUE(origin,seq))`);
      await q('CREATE INDEX IF NOT EXISTS rb1_expiry ON rb1_events(created)');
      // Publisher-local deletion credentials never enter signed records or peer data.
      await q(`CREATE TABLE IF NOT EXISTS rb1_deletions (
        id TEXT PRIMARY KEY REFERENCES rb1_events(id) ON DELETE CASCADE,
        delete_hash TEXT NOT NULL CHECK(length(delete_hash)=64))`);
      await q('CREATE TABLE IF NOT EXISTS rb1_seen (digest TEXT PRIMARY KEY, expires BIGINT NOT NULL)');
      await q('CREATE TABLE IF NOT EXISTS rb1_flags (id TEXT PRIMARY KEY)');
      await q('CREATE TABLE IF NOT EXISTS rb2_network (slot INTEGER PRIMARY KEY, name TEXT NOT NULL, version BIGINT NOT NULL, fingerprint TEXT NOT NULL)');
      if (!mesh) check(!(await q('SELECT slot FROM rb2_network WHERE slot=1')).length,'Mesh directory required to open this database');
      if (mesh) {
        await q('CREATE TABLE IF NOT EXISTS rb2_heads (source TEXT PRIMARY KEY, rev BIGINT NOT NULL, issued BIGINT NOT NULL, sig TEXT NOT NULL)');
        await q('CREATE TABLE IF NOT EXISTS rb2_proofs (source TEXT PRIMARY KEY, leaves TEXT NOT NULL, expires BIGINT NOT NULL)');
        const [old] = await q('SELECT * FROM rb2_network WHERE slot=1');
        const dbNetwork = mesh.v===3 ? 'open:'+mesh.network : mesh.network;
        if (old) {
          check(old.name === dbNetwork && (mesh.v===3 || mesh.version > Number(old.version) ||
            (mesh.version === Number(old.version) && mesh.fingerprint === old.fingerprint)), 'Network rollback or conflict');
        } else {
          check(!(await q('SELECT origin FROM rb1_cursors LIMIT 1')).length, 'Mesh requires a fresh database');
        }
        await q('INSERT INTO rb2_network(slot,name,version,fingerprint) VALUES(1,?,?,?) ON CONFLICT(slot) DO UPDATE SET version=excluded.version,fingerprint=excluded.fingerprint',
          [dbNetwork,mesh.version,mesh.fingerprint]);
      }
      if (!isPg) await q(`CREATE INDEX IF NOT EXISTS rb4_feed ON rb1_events(created DESC,id ASC,origin) WHERE kind='post' AND hidden=0`);
      await q(`CREATE INDEX IF NOT EXISTS rb1_feed ON rb1_events(created DESC,id ASC)
        WHERE kind='post' AND hidden=0`);
    }, true, true);
  } catch (error) {
    await close();
    throw error;
  }

  const decode = row => JSON.parse(row.body);
  const read = async (q, id) => {
    const [row] = await q('SELECT body FROM rb1_events WHERE id=?', [id]);
    return row ? decode(row) : null;
  };
  const next = async q => {
    const [row] = await q('UPDATE rb1_meta SET rev=rev+1 WHERE slot=1 RETURNING rev');
    return revision(row.rev);
  };
  const insert = (q, e) => q(`INSERT INTO rb1_events(id,origin,seq,created,kind,body)
    VALUES(?,?,?,?,?,?)`, [e.id, e.origin, e.seq, e.created, e.kind, JSON.stringify(e)]);
  const replace = async (q, e) => {
    await q(`UPDATE rb1_events SET seq=?,kind='remove',body=?
      WHERE id=?`, [e.seq, JSON.stringify(e), e.id]);
    await q('DELETE FROM rb1_deletions WHERE id=?', [e.id]);
  };
  const cursor = async (q, peer) => {
    const [row] = await q('SELECT rev FROM rb1_cursors WHERE origin=?', [peer]);
    return row ? revision(row.rev) : 0;
  };

  // Store the signature and revision separately so expired text is never
  // retained in a second snapshot blob. Only live records constrain updates.
  async function state(q, source, now) {
    const local = source === origin;
    const [head] = local ? await q('SELECT rev FROM rb1_meta WHERE slot=1')
      : await q('SELECT rev,issued,sig FROM rb2_heads WHERE source=?',[source]);
    if (!head) return null;
    const rows = await q('SELECT body,hidden FROM rb1_events WHERE origin=? AND created>? ORDER BY seq',[source,now-TTL]);
    return {v:2,network:mesh.network,origin:source,revision:revision(head.rev),issued:local?now:Number(head.issued),
      sig:head.sig,events:rows.map(decode),withheld:rows.some(r=>r.hidden && decode(r).kind==='post')};
  }

  return {
    setSources(ids) {
      check(mesh?.v===3 && mesh.auto && Array.isArray(ids) && ids.includes(origin) &&
        ids.length<=16 && new Set(ids).size===ids.length && ids.every(validOrigin), 'Invalid linked publishers');
      sources.splice(0,sources.length,...ids);
      allowed=placeholders();
    },
    async snapshot(source,now) {
      check(mesh && sources.includes(source),'Unknown origin');
      return run(q=>state(q,source,now),true);
    },
    async hasProof(source,sig,now) {
      return run(async q=>Boolean((await q('SELECT 1 FROM rb2_proofs JOIN rb2_heads USING(source) WHERE source=? AND sig=? AND expires>?',[source,sig,now])).length));
    },
    async proofLeaves(source,sig,now) {
      const [row]=await run(q=>q('SELECT leaves FROM rb2_proofs JOIN rb2_heads USING(source) WHERE source=? AND sig=? AND expires>?',[source,sig,now]));
      return row ? JSON.parse(row.leaves).map(sig=>({sig})) : null;
    },
    async mergeSnapshot(doc,now) {
      const source=doc.origin;
      check(mesh && source!==origin && sources.includes(source),'Unapproved publisher');
      const nextDoc=verifySnapshot(structuredClone(doc),{network:mesh.network,origin:source,now});
      return run(async q=>{
        const old=await state(q,source,now);
        chooseSnapshot(old,{...nextDoc,events:nextDoc.events.filter(e=>e.created>now-TTL)});
        if (old?.sig===nextDoc.sig) return false;
        const known=new Map(old?.events.map(e=>[e.id,e]));
        for(const event of nextDoc.events) {
          if(event.created<=now-TTL) continue;
          const prior=known.get(event.id);
          if(!prior) await insert(q,event);
          else if(prior.sig!==event.sig) await replace(q,event);
        }
        await q('INSERT INTO rb2_heads(source,rev,issued,sig) VALUES(?,?,?,?) ON CONFLICT(source) DO UPDATE SET rev=excluded.rev,issued=excluded.issued,sig=excluded.sig',
          [source,nextDoc.revision,nextDoc.issued,nextDoc.sig]);
        await q('INSERT INTO rb2_proofs(source,leaves,expires) VALUES(?,?,?) ON CONFLICT(source) DO UPDATE SET leaves=excluded.leaves,expires=excluded.expires',
          [source,JSON.stringify(nextDoc.events.map(e=>e.sig)),nextDoc.issued+120000]);
        return true;
      },true);
    },
    // No client IP, content, post ID or persistent client handle in this table.
    async claim(digest, expires) {
      return run(async q => (await q('INSERT INTO rb1_seen(digest,expires) VALUES(?,?) ON CONFLICT(digest) DO NOTHING RETURNING digest',
        [digest,expires])).length === 1, true);
    },

    async flag(id, now) {
      await run(q => q(`INSERT INTO rb1_flags(id) SELECT id FROM rb1_events
        WHERE id=? AND kind='post' AND hidden=0 AND created>? ${allowed}${fresh}
        ON CONFLICT(id) DO NOTHING`, [id,now-TTL,...filterArgs(now)]), true);
    },

    async flagged(now) {
      return run(async q => (await q(`SELECT body FROM rb1_events JOIN rb1_flags USING(id)
        WHERE kind='post' AND hidden=0 AND created>? ${allowed} ORDER BY created ASC LIMIT 200`,
        [now-TTL,...(sources || [])])).map(decode));
    },

    async publish(build, deleteHash) {
      check(deleteHash === undefined || validHash(deleteHash), 'Invalid deletion hash');
      return run(async q => {
        const seq = await next(q);
        const e = build(seq);
        if(mesh) {
          const [count]=await q('SELECT COUNT(*) AS n FROM rb1_events WHERE origin=? AND created>?',[origin,e.created-TTL]);
          check(Number(count.n)<1000,'Snapshot full');
        }
        verifyEvent(e, origin, e.created);
        check(e.kind === 'post' && e.seq === seq, 'Invalid local post');
        await insert(q, e);
        if (deleteHash !== undefined) {
          await q('INSERT INTO rb1_deletions(id,delete_hash) VALUES(?,?)', [e.id,deleteHash]);
        }
        return e;
      }, true);
    },

    async remove(id, build, now, optionalHash) {
      if (optionalHash !== undefined && !validHash(optionalHash)) return null;
      return run(async q => {
        const old = await read(q, id);
        if (!old || old.origin !== origin || old.kind !== 'post' ||
            old.created <= now - TTL) return null;
        // Only trusted moderator callers omit the hash.
        if (optionalHash !== undefined) {
          const [row] = await q('SELECT delete_hash FROM rb1_deletions WHERE id=?', [id]);
          if (!row || !validHash(row.delete_hash) ||
              !timingSafeEqual(Buffer.from(row.delete_hash,'hex'),Buffer.from(optionalHash,'hex'))) return null;
        }
        const seq = await next(q);
        const e = build(seq, { ...old });
        verifyEvent(e, origin, now);
        check(e.kind === 'remove' && e.seq === seq && e.id === id &&
          e.created === old.created && e.nonce === old.nonce, 'Invalid local removal');
        await replace(q, e);
        return e;
      }, true);
    },

    async changes(after, limit, now) {
      check(Number.isSafeInteger(limit) && limit > 0, 'Invalid page limit');
      return run(async q => (await q(`SELECT body FROM rb1_events
        WHERE origin=? AND seq>? AND created>? AND (hidden=0 OR kind='remove')
        ORDER BY seq ASC LIMIT ?`, [origin, revision(after), now - TTL, limit])).map(decode));
    },

    async cursor(peerOrigin) {
      return run(q => cursor(q, peerOrigin));
    },

    async apply(peerOrigin, after, events, now = Date.now()) {
      check(!mesh,'Direct imports disabled in mesh mode');
      check(peerOrigin !== origin && Array.isArray(events), 'Invalid remote page');
      check(validOrigin(peerOrigin), "Invalid peer origin");
      const expected = revision(after);
      const page = structuredClone(events).map(e => verifyEvent(e, peerOrigin, now));
      return run(async q => {
        if (await cursor(q, peerOrigin) !== expected) return false;
        let last = expected;
        for (const e of page) {
          check(e.seq > last, 'Unsorted remote page');
          last = e.seq;
          const old = await read(q, e.id);
          if (!old) await insert(q, e);
          else {
            check(old.origin === peerOrigin && old.created === e.created &&
              old.nonce === e.nonce, 'Conflicting event identity');
            if (old.kind === 'remove') continue;
            check(e.kind === 'remove', 'Conflicting post');
            await replace(q, e);
          }
        }
        if (page.length) await q(`INSERT INTO rb1_cursors(origin,rev) VALUES(?,?)
          ON CONFLICT(origin) DO UPDATE SET rev=excluded.rev`, [peerOrigin, last]);
        return true;
      }, true);
    },

    async feed(now, limit = 100, offset = 0) {
      return run(async q => (await q(`SELECT body FROM rb1_events ${isPg ? '' : 'INDEXED BY rb4_feed'}
        WHERE kind='post' AND hidden=0 AND created>? ${allowed}${fresh}
        ORDER BY created DESC,id ASC LIMIT ? OFFSET ?`, [now - TTL, ...filterArgs(now), limit, offset])).map(decode));
    },

    async get(id) {
      return run(q => read(q, id));
    },

    async hide(id, now) {
      return run(async q => (await q(`UPDATE rb1_events SET hidden=1
        WHERE id=? AND kind='post' AND hidden=0 AND created>? RETURNING id`,
      [id, now - TTL])).length > 0, true);
    },

    async sweep(now) {
      await run(async q => {
        // Expired events cascade to their private deletion credentials.
        await q('DELETE FROM rb1_events WHERE created<=?', [now - TTL]);
        await q('DELETE FROM rb1_seen WHERE expires<=?', [now]);
        if(mesh) await q('DELETE FROM rb2_proofs WHERE expires<=?', [now]);
        if(mesh?.auto) await q('DELETE FROM rb2_heads WHERE issued<=? AND source NOT IN (SELECT origin FROM rb1_events)', [now-TTL]);
        await q("DELETE FROM rb1_flags WHERE id NOT IN (SELECT id FROM rb1_events WHERE kind='post' AND hidden=0)");
      }, true);
    },

    close
  };
}
