// Audit hash chain (issue #20; SECURITY.md §9.12; D-125): 50 concurrent writers in separate transactions that also
// write other tables, verification while they run, `sbrain audit verify|head`, and tampering by a superuser who
// bypasses the triggers. Runs only with SBRAIN_TEST_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAudit } from '../src/cli/audit.js';
import { createPool, type Sql } from '../src/core/db.js';
import { sha256 } from '../src/core/hash.js';
import { auditHead, verifyAuditChain } from '../src/gate/audit.js';
import { audit } from '../src/gate/gateway.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

class Rollback extends Error {}

const cli = async (sql: Sql, argv: string[]) => {
  const lines: string[] = [];
  const code = await runAudit(argv, sql, (l) => lines.push(l));
  return { code, out: JSON.parse(lines.join('')) as unknown };
};

describe.skipIf(!TEST_DB_URL)('audit chain (live database)', () => {
  describe('under 50 concurrent writers', () => {
    let db: FreshDb;
    let pool: Sql;
    beforeAll(async () => {
      db = await freshDb();
      pool = createPool({ url: db.url, role: 'sbrain_gate', max: 50 });
    });
    afterAll(async () => {
      await pool.end();
      await db.drop();
    });

    it('keeps one unforked chain whose order is the seq order, with rollbacks and other tables in the mix', async () => {
      const writers = Array.from({ length: 50 }, (_, i) => pool.begin(async (tx) => {
        if (i % 2 === 0) {
          await tx`INSERT INTO sim_outbox (idem_key, channel, text) VALUES (${sha256(`w${i}`)}, 'general', 'concurrency')`;
        }
        await tx`SELECT pg_sleep(${(i * 7) % 10 / 1000})`;
        await audit(tx, { actor: 'test', event: `w${i}.a`, payload: { i } });
        await tx`INSERT INTO source_cursors (source_id, cursor_key, value) VALUES ('sim', ${`w${i}`}, ${String(i)})`;
        if (i % 5 === 0) await audit(tx, { actor: 'test', event: `w${i}.b` });
        if (i % 10 === 3) throw new Rollback(); // burns seq values: gaps are legitimate
        return i;
      }).then(() => 'committed' as const, (e: unknown) => {
        if (e instanceof Rollback) return 'rolled_back' as const;
        throw e;
      }));
      // Readers verify while the writers run: each sees a consistent snapshot.
      const readers = Array.from({ length: 5 }, () => verifyAuditChain(db.sql));
      const results = await Promise.all(writers);
      for (const r of await Promise.all(readers)) expect(r).toMatchObject({ ok: true, broken: null });

      const committed = results.flatMap((r, i) => (r === 'committed' ? [i] : []));
      expect(committed.length).toBe(45);
      const expectedRows = committed.reduce((n, i) => n + (i % 5 === 0 ? 2 : 1), 0);
      const v = await verifyAuditChain(db.sql, { batch: 7 }); // small batches exercise the paging
      expect(v).toMatchObject({ ok: true, rows: expectedRows, broken: null });

      const rows = await db.sql<{ seq: string; at: Date; event: string }[]>`SELECT seq::text AS seq, at, event FROM audit_log ORDER BY audit_log.seq`;
      expect(new Set(rows.map((r) => r.event)).size).toBe(expectedRows);
      for (let k = 1; k < rows.length; k++) {
        expect(rows[k]?.at.getTime()).toBeGreaterThanOrEqual(rows[k - 1]?.at.getTime() ?? 0); // chain order = time order
      }
      // Both writes of a transaction are adjacent: the advisory lock is held to commit.
      for (const i of committed.filter((x) => x % 5 === 0)) {
        const a = rows.findIndex((r) => r.event === `w${i}.a`);
        expect(rows[a + 1]?.event).toBe(`w${i}.b`);
      }
      const others = await db.sql`SELECT count(*)::int AS n FROM source_cursors WHERE cursor_key LIKE 'w%'`;
      expect(others[0]?.['n']).toBe(45);
    }, 60_000);
  });

  describe('verify, head and tampering', () => {
    let db: FreshDb;
    let superuser = false;
    beforeAll(async () => {
      db = await freshDb();
      for (let i = 0; i < 10; i++) await db.sql`INSERT INTO audit_log (actor, event, payload) VALUES ('t', ${`e${i}`}, ${db.sql.json({ i })})`;
      const [r] = await db.sql<{ s: boolean }[]>`SELECT rolsuper AS s FROM pg_roles WHERE rolname = current_user`;
      superuser = r?.s === true;
    });
    afterAll(async () => {
      await db.drop();
    });

    /** Runs `fn` as a superuser with the triggers bypassed (session_replication_role = replica), then restores. */
    const asTamperer = (fn: (tx: Sql) => Promise<unknown>) => db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await fn(tx as unknown as Sql);
    });
    const seqs = async () => (await db.sql<{ seq: string }[]>`SELECT seq::text AS seq FROM audit_log ORDER BY audit_log.seq`).map((r) => Number(r.seq));

    it('verifies a clean chain; `sbrain audit verify` exits 0 and `sbrain audit head` prints {seq, hash, at}', async () => {
      const s = await seqs();
      const last = s[s.length - 1] ?? 0;
      const { code, out } = await cli(db.sql, ['verify']);
      expect(code).toBe(0);
      expect(out).toMatchObject({ ok: true, rows: 10, broken: null, head: { seq: last } });
      const head = await cli(db.sql, ['head']);
      expect(head.code).toBe(0);
      expect(head.out).toEqual({ seq: last, hash: expect.stringMatching(/^[0-9a-f]{64}$/), at: expect.any(String) });
      expect(await auditHead(db.sql, new Date('2000-01-01T00:00:00Z'))).toBeNull();
      const h = head.out as { seq: number; hash: string; at: string };
      expect(await auditHead(db.sql, new Date(Date.parse(h.at) + 1))).toMatchObject({ seq: last }); // `at` is cut to ms
      expect((await cli(db.sql, ['verify', '--anchor', `${h.seq}:${h.hash}`])).code).toBe(0);
    });

    it('rejects bad usage with exit 64', async () => {
      for (const argv of [[], ['nope'], ['verify', '--anchor'], ['verify', '--anchor', '1:zz'], ['head', '--as-of', 'not a date'], ['verify', 'x', 'y', 'z']]) {
        expect((await cli(db.sql, argv)).code, argv.join(' ')).toBe(64);
      }
    });

    it('append-only holds for the service role: updates, deletes and truncates are refused', async () => {
      await expect(db.sql`UPDATE audit_log SET actor = 'x' WHERE seq = (SELECT min(seq) FROM audit_log)`).rejects.toThrow(/append-only/);
      await expect(db.sql`DELETE FROM audit_log`).rejects.toThrow(/append-only/);
      await expect(db.sql`TRUNCATE audit_log`).rejects.toThrow(/append-only/);
    });

    it('detects an edited row, a deleted row and a forged row written with the triggers bypassed', async (ctx) => {
      if (!superuser) ctx.skip();
      const s = await seqs();
      const k = s[4] ?? 0;
      const anchor = await auditHead(db.sql);
      if (!anchor) throw new Error('no head');

      // 1. edit a field in place
      await asTamperer((tx) => tx`UPDATE audit_log SET actor = 'mallory' WHERE seq = ${k}`);
      expect(await cli(db.sql, ['verify'])).toMatchObject({ code: 1, out: { ok: false, broken: { seq: k, reason: 'hash' } } });
      await asTamperer((tx) => tx`UPDATE audit_log SET actor = 't' WHERE seq = ${k}`);
      expect((await verifyAuditChain(db.sql)).ok).toBe(true);

      // 2. delete a row in the middle: the next row's link breaks
      await db.sql`CREATE TABLE audit_saved AS SELECT * FROM audit_log WHERE seq = ${k}`; // keeps `at` to the µs
      await asTamperer((tx) => tx`DELETE FROM audit_log WHERE seq = ${k}`);
      expect(await verifyAuditChain(db.sql)).toMatchObject({ ok: false, broken: { seq: s[5], reason: 'prev_hash' } });
      await asTamperer((tx) => tx`INSERT INTO audit_log SELECT * FROM audit_saved`);
      expect((await verifyAuditChain(db.sql)).ok).toBe(true);

      // 3. append a forged row without the trigger
      const forged = (anchor.seq + 1000).toString();
      await asTamperer((tx) => tx`
        INSERT INTO audit_log (seq, at, actor, event, prev_hash, hash)
        VALUES (${forged}::bigint, now(), 'mallory', 'forged', ${Buffer.from(anchor.hash, 'hex')}, ${Buffer.alloc(32, 1)})`);
      expect(await verifyAuditChain(db.sql)).toMatchObject({ ok: false, broken: { seq: Number(forged), reason: 'hash' } });
      await asTamperer((tx) => tx`DELETE FROM audit_log WHERE seq = ${forged}::bigint`);
      expect((await verifyAuditChain(db.sql)).ok).toBe(true);
    });

    it('a consistent rewrite of the tail or a truncated tail only shows against an anchor', async (ctx) => {
      if (!superuser) ctx.skip();
      const anchor = await auditHead(db.sql);
      if (!anchor) throw new Error('no head');
      const s = await seqs();
      const k = s[6] ?? 0;
      const arg = `${anchor.seq}:${anchor.hash}`;

      // Rewrite row k and re-chain every row after it, as a careful superuser would.
      await asTamperer(async (tx) => {
        await tx`UPDATE audit_log SET actor = 'mallory' WHERE seq = ${k}`;
        for (const seq of s.filter((x) => x >= k)) {
          await tx`
            UPDATE audit_log a SET prev_hash = p.h,
              hash = audit_row_hash(p.h, a.seq, a.at, a.actor, a.session_id, a.event, a.ref, a.payload_hash, a.payload)
            FROM (SELECT (SELECT hash FROM audit_log WHERE seq < ${seq} ORDER BY seq DESC LIMIT 1) AS h) p
            WHERE a.seq = ${seq}`;
        }
      });
      expect((await cli(db.sql, ['verify'])).code).toBe(0); // the chain alone can't tell
      expect(await cli(db.sql, ['verify', '--anchor', arg]))
        .toMatchObject({ code: 1, out: { broken: { seq: anchor.seq, reason: 'anchor_mismatch' } } });

      // Drop the last two rows: the chain still links, the anchored row is gone.
      await asTamperer((tx) => tx`DELETE FROM audit_log WHERE seq >= ${s[8] ?? 0}`);
      expect((await cli(db.sql, ['verify'])).code).toBe(0);
      expect(await cli(db.sql, ['verify', '--anchor', arg]))
        .toMatchObject({ code: 1, out: { broken: { seq: anchor.seq, reason: 'anchor_missing' } } });
    });
  });
});
