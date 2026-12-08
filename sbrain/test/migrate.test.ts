// Integration test for the migration runner. Runs only when SBRAIN_TEST_DATABASE_URL points at a throwaway
// PostgreSQL 18 server with pgvector available (see README "Development"); skipped otherwise.

import { appendFileSync, cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate } from '../src/core/migrate.js';
import { freshDb, TEST_DB_URL, type FreshDb } from './support/db.js';

// Each test migrates a fresh database from 0001: under the full suite's parallel load that can pass vitest's 5 s default.
describe.skipIf(!TEST_DB_URL)('migrate (live database)', { timeout: 30_000 }, () => {
  let db: FreshDb;
  const tmp = mkdtempSync(join(tmpdir(), 'sbrain-migrations-'));
  const all = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  beforeAll(async () => {
    db = await freshDb({ migrate: false });
  });
  afterAll(async () => {
    rmSync(tmp, { recursive: true, force: true });
    await db.drop();
  });

  it('applies every migration once, then nothing, even when run concurrently', async () => {
    const [a, b] = await Promise.all([migrate(db.sql), migrate(db.sql)]);
    expect([...(a ?? []), ...(b ?? [])].sort()).toEqual(all);
    expect(await migrate(db.sql)).toEqual([]);
    const exts = await db.sql`SELECT extname FROM pg_extension ORDER BY extname`;
    expect(exts.map((r) => r['extname'])).toEqual(expect.arrayContaining(['btree_gist', 'pg_trgm', 'unaccent', 'vector']));
    const [v] = await db.sql`SELECT uuidv7() AS id`; // PG18 builtin (§2.2)
    expect(String(v?.['id'])).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('0014 (gate v2, D-256) migrates live rows: step-up decisions, capabilities, labels, known recipients, the lock row', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0013-'));
    try {
      for (const f of all.filter((f) => f < '0014')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
      const [s] = await sql<{ id: string }[]>`
        INSERT INTO sessions (tree_id, agent_id, domain, origin_channel, allowed_actions, token_hash, budget_tokens, expires_at, integrity)
        VALUES (uuidv7(), 'cos', 'synthetic', 'event', '{chat.send}', ${Buffer.alloc(32, 1)}, 1, now() + interval '1 hour', 'owner')
        RETURNING id`;
      await sql`
        INSERT INTO actions (session_id, type, type_version, tier, params, derived, domain, policy_rev, seq, action_hash, decision,
                             decision_trace, status)
        VALUES (${s?.id ?? null}, 'chat.send', 1, 'R2', '{}', '{}', 'synthetic', 'x', 0, ${Buffer.alloc(32, 2)}, 'needs_step_up', '[]', 'denied')`;
      await sql`INSERT INTO known_recipients (recipient, via) VALUES ('chat:general', 'seed')`;
      await sql`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, content_hash, origin, integrity)
        VALUES ('sim', 'synthetic', 'in', 'k1', 1, now(), '\\x00', 'external', 'untrusted')`;
      expect(await sql`SELECT 1 FROM system_flags WHERE key = 'telegram_lock'`).toHaveLength(1);

      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '0014'));
      expect(await sql`SELECT decision FROM actions`).toEqual([{ decision: 'needs_approval' }]);
      await expect(sql`UPDATE actions SET decision = 'needs_step_up'`).rejects.toMatchObject({ code: '23514' });
      const cols = await sql<{ t: string; c: string }[]>`
        SELECT table_name AS t, column_name AS c FROM information_schema.columns
        WHERE (table_name, column_name) IN (('sessions', 'allowed_actions'), ('sessions', 'integrity'), ('events', 'integrity'),
                                            ('actions', 'tier'), ('actions', 'policy_rev'))`;
      expect(cols).toEqual([]);
      expect(await sql`SELECT 1 FROM pg_tables WHERE tablename = 'known_recipients'`).toHaveLength(0);
      expect(await sql`SELECT 1 FROM system_flags WHERE key = 'telegram_lock'`).toHaveLength(0);
      // claim_insert no longer reads a session label: an agent claim without evidence is `agent` and clean.
      const [n] = await sql<{ id: string }[]>`SELECT claim_insert('gate:agent', ${sql.json({ session_id: s?.id ?? null, author: 'cos',
        kind: 'fact', status: 'proposed', text: 'x', domain: 'synthetic' })}) AS id`;
      const [c] = await sql<{ origin: string; clean_chain: boolean }[]>`SELECT origin, clean_chain FROM claims WHERE id = ${n?.id ?? null}`;
      expect(c).toEqual({ origin: 'agent', clean_chain: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0016 (scope, D-261) backfills every row: source default, project, domain; owner-wide claims stay unscoped', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0015-'));
    try {
      for (const f of all.filter((f) => f < '0016')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                VALUES ('tg', 'telegram_user', '1', 'personal', ARRAY['in'], 'active', 'owner')`;
      const [proj] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('project', 'atlas') RETURNING id`;
      await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${proj?.id ?? null}, 'project', 'atlas')`;
      const [e1] = await sql<{ id: string }[]>`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, content_hash, origin)
        VALUES ('tg', 'personal', 'in', 'k1', 1, now(), '\\x00', 'external') RETURNING id`;
      await sql`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, content_hash, origin, project_id)
        VALUES ('sim', 'synthetic', 'in', 'k2', 1, now(), '\\x00', 'external', ${proj?.id ?? null})`;
      await sql`INSERT INTO cases (domain, thread_key, ask_hash, source_event) VALUES ('personal', 't1', '\\x01', ${e1?.id ?? null})`;
      await sql`INSERT INTO commitments (side, text, dated, domain, source_event) VALUES ('me', 'x', false, 'personal', ${e1?.id ?? null})`;
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'step', '{}', ${'0'.repeat(64)})`;
      const [s] = await sql<{ id: string }[]>`
        INSERT INTO sessions (tree_id, agent_id, domain, origin_channel, token_hash, budget_tokens, expires_at)
        VALUES (uuidv7(), 'cos', 'personal', 'event', ${Buffer.alloc(32, 1)}, 1, now() + interval '1 hour') RETURNING id`;
      for (const kind of ['fact', 'preference']) {
        await sql`SELECT claim_insert('gate:agent', ${sql.json({ session_id: s?.id ?? null, author: 'cos', kind, status: 'proposed',
          text: kind, domain: 'personal' })})`;
      }

      // Up to 0029: 0030 (D-326) then merges pro and perso into main (its own test below).
      const upto = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0029-'));
      for (const f of all.filter((f) => f < '0030')) cpSync(join(MIGRATIONS_DIR, f), join(upto, f));
      try {
        expect(await migrate(sql, upto)).toEqual(all.filter((f) => f >= '0016' && f < '0030'));
      } finally {
        rmSync(upto, { recursive: true, force: true });
      }
      expect(await sql`SELECT object_key, scope FROM events ORDER BY object_key`).toEqual([
        { object_key: 'k1', scope: 'perso' }, { object_key: 'k2', scope: 'project:atlas' }]);
      expect(await sql`SELECT scope FROM cases`).toEqual([{ scope: 'perso' }]);
      expect(await sql`SELECT scope FROM commitments`).toEqual([{ scope: 'perso' }]);
      expect(await sql`SELECT kind, scope FROM claims ORDER BY kind`).toEqual([
        { kind: 'fact', scope: 'perso' }, { kind: 'preference', scope: null }]);
      // New rows without a scope get one at insert; a bad scope is refused.
      await sql`INSERT INTO cases (domain, thread_key, ask_hash, project_id) VALUES ('work', 't2', '\\x02', ${proj?.id ?? null})`;
      expect(await sql`SELECT scope FROM cases WHERE thread_key = 't2'`).toEqual([{ scope: 'project:atlas' }]);
      await expect(sql`UPDATE events SET scope = 'team' WHERE object_key = 'k1'`).rejects.toMatchObject({ code: '23514' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0017 (agents v2, D-277): agent sessions\' runtime becomes `agent`, the legacy names are refused afterwards', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0016-'));
    try {
      for (const f of all.filter((f) => f < '0017')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'harness', '{}', ${'0'.repeat(64)}),
                ('qreader', 'step', 'step', '{}', ${'0'.repeat(64)}), ('pl:x', 'lead', 'harness', '{}', ${'0'.repeat(64)})`;
      await sql`INSERT INTO threads (agent_id, surface, domain) VALUES ('cos', 'app', 'synthetic')`;

      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '0017'));
      // 0029 (D-325) then makes `cos` the case step's row and adds the main agent's
      expect(await sql`SELECT id, runtime FROM agents ORDER BY id`).toEqual([{ id: 'cos', runtime: 'step' },
        { id: 'main', runtime: 'agent' }, { id: 'pl:x', runtime: 'agent' }, { id: 'qreader', runtime: 'step' }]);
      await expect(sql`UPDATE agents SET runtime = 'harness' WHERE id = 'cos'`).rejects.toMatchObject({ code: '23514' });
      expect(await sql`SELECT engine_session_id FROM threads`).toEqual([{ engine_session_id: null }]);
      await sql`INSERT INTO threads (agent_id, surface, domain) VALUES ('cos', 'telegram', 'synthetic')`;
      const [m] = await sql<{ id: string }[]>`
        INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key) VALUES ('cos', 'cos', '{"v":1}', 'k') RETURNING id`;
      await expect(sql`INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key) VALUES ('cos', 'cos', '{}', 'k')`)
        .rejects.toMatchObject({ code: '23505' });
      expect(m?.id).toBeDefined();
      await sql`INSERT INTO notifications (kind, tier, delivery, dedup_key) VALUES ('agent', 'decide', 'now', 'x')`;
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0022 (engine pool, D-287): plan_windows is rebuilt per lane and account; the new lane columns start empty', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0021-'));
    try {
      for (const f of all.filter((f) => f < '0022')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO plan_windows (provider, window_name, status, utilization) VALUES ('anthropic', '7d', 'allowed', 0.5)`;
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'agent', '{}', ${'0'.repeat(64)})`;
      await sql`INSERT INTO threads (agent_id, surface, domain) VALUES ('cos', 'app', 'synthetic')`;
      await sql`INSERT INTO ledger (provider, kind, tokens) VALUES ('anthropic', 'settle', 10)`;
      await sql`INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key) VALUES ('cos', 'cos', '{"v":1}', 'k')`;

      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '0022'));
      expect(await sql`SELECT * FROM plan_windows`).toEqual([]); // a cache: refilled by the next response or poll
      const pk = await sql<{ c: string }[]>`
        SELECT a.attname AS c FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = 'plan_windows'::regclass AND i.indisprimary ORDER BY array_position(i.indkey::int2[], a.attnum)`;
      expect(pk.map((r) => r.c)).toEqual(['lane', 'account', 'window_name']);
      expect(await sql`SELECT engine_lane FROM threads`).toEqual([{ engine_lane: null }]);
      expect(await sql`SELECT lane, account, usd_micros FROM ledger`).toEqual([{ lane: null, account: null, usd_micros: null }]);
      expect(await sql`SELECT engine, lane, model FROM missions`).toEqual([{ engine: null, lane: null, model: null }]);
      await sql`UPDATE missions SET engine = 'codex', lane = 'codex', model = 'gpt-6.2-sol'`;
      await expect(sql`UPDATE missions SET engine = 'gemini'`).rejects.toMatchObject({ code: '23514' });
      await expect(sql`UPDATE threads SET engine_lane = 'claude-c'`).rejects.toMatchObject({ code: '23514' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0023 (mission_events, D-308): an existing mission gets no review; the event table starts empty; forget reports it', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0022-'));
    try {
      for (const f of all.filter((f) => f < '0023')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'agent', '{}', ${'0'.repeat(64)})`;
      await sql`INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key) VALUES ('cos', 'cos', '{"v":1}', 'k')`;

      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '0023'));
      expect(await sql`SELECT review FROM missions`).toEqual([{ review: null }]);
      expect(await sql`SELECT count(*)::int AS n FROM mission_events`).toEqual([{ n: 0 }]);
      // memory_forget keeps its name and signature (older code calls it unchanged) and returns the new count
      const [f] = await sql<{ args: string }[]>`
        SELECT pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p WHERE p.proname = 'memory_forget'`;
      expect(f?.args).toBe('p_actor text, p_kind text, p_target text, p_action uuid');
      const [out] = await sql<{ o: Record<string, number> }[]>`SELECT memory_forget('gate:owner', 'source', 'sim', uuidv7()) AS o`;
      expect(out?.o).toMatchObject({ events: 0, missions: 0, mission_events: 0, background_runs: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0029 (main agent, D-325): CoS, Lead Pro and Lead Perso threads, missions, topics, notifications and heartbeat jobs move to main', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0028-'));
    try {
      for (const f of all.filter((f) => f < '0029')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      const sha = '0'.repeat(64);
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('cos', 'cos', 'agent', '{}', ${sha}),
                ('lead:pro', 'lead', 'agent', '{}', ${sha}), ('lead:perso', 'lead', 'agent', '{}', ${sha}),
                ('pl:x', 'lead', 'agent', '{}', ${sha})`;
      const eng = '01900000-0000-7000-8000-000000000001';
      await sql`INSERT INTO threads (agent_id, surface, domain, engine_session_id, engine_lane) VALUES
                ('cos', 'telegram', 'synthetic', ${eng}, 'claude-a'), ('lead:perso', 'app', 'synthetic', NULL, NULL),
                ('lead:pro', 'telegram', 'synthetic', NULL, NULL), ('pl:x', 'app', 'synthetic', ${eng}, 'claude-a')`;
      await sql`INSERT INTO missions (owner_agent, created_by_agent, brief, idem_key) VALUES
                ('lead:perso', 'cos', '{"v":1}', 'm1'), ('pl:x', 'pl:x', '{"v":1}', 'm2')`;
      await sql`INSERT INTO telegram_topics (chat_id, key, thread_id, title) VALUES (-1001, 'cos', 2, 'CoS'),
                (-1001, 'lead:pro', 3, 'Pro'), (-1001, 'lead:perso', 4, 'Perso'), (-1001, 'pl:x', 5, 'x'), (-1001, 'system', 6, 'System')`;
      await sql`INSERT INTO notifications (kind, tier, delivery, topic, delivered_at) VALUES
                ('agent', 'decide', 'now', 'lead:perso', NULL), ('agent', 'decide', 'now', 'lead:pro', now()),
                ('agent', 'decide', 'now', 'pl:x', NULL)`;
      await sql`INSERT INTO jobs (task, payload, job_key) VALUES ('cos.heartbeat', '{"heartbeat_id": "x"}', 'heartbeat:x')`;

      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '0029'));
      expect(await sql`SELECT id, role, runtime, status FROM agents ORDER BY id`).toEqual([
        { id: 'cos', role: 'step', runtime: 'step', status: 'retired' }, { id: 'lead:perso', role: 'lead', runtime: 'agent', status: 'retired' },
        { id: 'lead:pro', role: 'lead', runtime: 'agent', status: 'retired' }, { id: 'main', role: 'main', runtime: 'agent', status: 'active' },
        { id: 'pl:x', role: 'lead', runtime: 'agent', status: 'active' }]);
      expect(await sql`SELECT agent_id, engine_session_id, engine_lane FROM threads ORDER BY agent_id, surface`).toEqual([
        { agent_id: 'main', engine_session_id: null, engine_lane: null }, { agent_id: 'main', engine_session_id: null, engine_lane: null },
        { agent_id: 'main', engine_session_id: null, engine_lane: null }, { agent_id: 'pl:x', engine_session_id: eng, engine_lane: 'claude-a' }]);
      expect(await sql`SELECT owner_agent, created_by_agent FROM missions ORDER BY idem_key`).toEqual([
        { owner_agent: 'main', created_by_agent: 'cos' }, { owner_agent: 'pl:x', created_by_agent: 'pl:x' }]);
      expect(await sql`SELECT key, thread_id FROM telegram_topics ORDER BY thread_id`).toEqual([
        { key: 'main', thread_id: 2 }, { key: 'pl:x', thread_id: 5 }, { key: 'system', thread_id: 6 }]);
      expect(await sql`SELECT topic, delivered_at IS NULL AS pending FROM notifications ORDER BY id`).toEqual([
        { topic: 'main', pending: true }, { topic: 'lead:pro', pending: false }, { topic: 'pl:x', pending: true }]);
      expect(await sql`SELECT task, job_key, status FROM jobs`).toEqual([{ task: 'heartbeat', job_key: 'heartbeat:x', status: 'queued' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0030 (scopes, D-326): pro and perso become main everywhere, a source default goes back to the domain, rules follow', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0029-'));
    try {
      for (const f of all.filter((f) => f < '0030')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO sources (id, connector, account_ref, domain, directions, default_scope, status, authorized_by)
                VALUES ('tg', 'telegram_user', '1', 'personal', ARRAY['in'], 'pro', 'active', 'owner'),
                       ('sl', 'slack', 'T/U', 'work', ARRAY['in'], 'project:atlas', 'active', 'owner')`;
      const [proj] = await sql<{ id: string }[]>`INSERT INTO entities (kind, name) VALUES ('project', 'atlas') RETURNING id`;
      await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${proj?.id ?? null}, 'project', 'atlas')`;
      const [conv] = await sql<{ id: string }[]>`
        INSERT INTO entities (kind, name, attrs) VALUES ('channel', 'telegram:-1', '{"key": "telegram:-1", "scope": "perso"}') RETURNING id`;
      await sql`INSERT INTO entity_aliases (entity_id, alias_kind, value) VALUES (${conv?.id ?? null}, 'conversation', 'telegram:-1')`;
      const [e1] = await sql<{ id: string }[]>`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, content_hash, origin, scope)
        VALUES ('tg', 'personal', 'in', 'k1', 1, now(), '\\x00', 'external', 'perso'),
               ('sl', 'work', 'in', 'k2', 1, now(), '\\x00', 'external', 'project:atlas') RETURNING id`;
      await sql`INSERT INTO cases (domain, thread_key, ask_hash, source_event, scope) VALUES ('personal', 't1', '\\x01', ${e1?.id ?? null}, 'perso')`;
      await sql`INSERT INTO commitments (side, text, dated, domain, scope) VALUES ('me', 'x', false, 'work', 'pro')`;
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)}),
                ('cos', 'step', 'step', '{}', ${'0'.repeat(64)})`;
      await sql`INSERT INTO threads (agent_id, surface, domain, scope) VALUES ('main', 'app', 'work', 'pro')`;
      const [s] = await sql<{ id: string }[]>`
        INSERT INTO sessions (tree_id, agent_id, domain, origin_channel, token_hash, budget_tokens, expires_at)
        VALUES (uuidv7(), 'cos', 'work', 'event', ${Buffer.alloc(32, 1)}, 1, now() + interval '1 hour') RETURNING id`;
      await sql`SELECT claim_insert('gate:agent', ${sql.json({ session_id: s?.id ?? null, author: 'cos', kind: 'fact', status: 'proposed',
        text: 'f', domain: 'work', scope: 'pro' })})`;

      // Up to 0031: 0032 (D-329) then drops the cases (its own test below).
      const upto = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0031-'));
      for (const f of all.filter((f) => f < '0032')) cpSync(join(MIGRATIONS_DIR, f), join(upto, f));
      try {
        expect(await migrate(sql, upto)).toEqual(all.filter((f) => f >= '0030' && f < '0032'));
      } finally {
        rmSync(upto, { recursive: true, force: true });
      }
      expect(await sql`SELECT id, default_scope FROM sources WHERE id IN ('tg', 'sl') ORDER BY id`).toEqual([
        { id: 'sl', default_scope: 'project:atlas' }, { id: 'tg', default_scope: null }]);
      expect(await sql`SELECT object_key, scope FROM events ORDER BY object_key`).toEqual([
        { object_key: 'k1', scope: 'main' }, { object_key: 'k2', scope: 'project:atlas' }]);
      expect(await sql`SELECT scope FROM cases`).toEqual([{ scope: 'main' }]);
      expect(await sql`SELECT scope FROM commitments`).toEqual([{ scope: 'main' }]);
      expect(await sql`SELECT scope FROM threads`).toEqual([{ scope: 'main' }]);
      expect(await sql`SELECT scope FROM claims`).toEqual([{ scope: 'main' }]);
      expect(await sql`SELECT attrs->>'scope' AS scope FROM entities WHERE id = ${conv?.id ?? null}`).toEqual([{ scope: 'main' }]);
      // A new event of a personal source defaults to main; the old scopes are refused from now on.
      await sql`INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, content_hash, origin)
                VALUES ('tg', 'personal', 'in', 'k3', 1, now(), '\\x00', 'external')`;
      expect(await sql`SELECT scope FROM events WHERE object_key = 'k3'`).toEqual([{ scope: 'main' }]);
      await expect(sql`UPDATE events SET scope = 'perso' WHERE object_key = 'k1'`).rejects.toMatchObject({ code: '23514' });
      await expect(sql`UPDATE sources SET default_scope = 'pro' WHERE id = 'sl'`).rejects.toMatchObject({ code: '23514' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0032 (no cases, D-329): the case tables, columns and jobs go; cos and checker are retired; forget and import still run', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0031-'));
    try {
      for (const f of all.filter((f) => f < '0032')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)}),
                ('cos', 'step', 'step', '{}', ${'0'.repeat(64)}), ('checker', 'step', 'step', '{}', ${'0'.repeat(64)})`;
      const [e] = await sql<{ id: string }[]>`
        INSERT INTO events (source_id, domain, direction, object_key, object_version, occurred_at, content_hash, origin, text, thread_key)
        VALUES ('sim', 'synthetic', 'in', 'k1', 1, now(), '\\x00', 'external', 'Can you send the notes?', 't1') RETURNING id`;
      const [c] = await sql<{ id: string }[]>`
        INSERT INTO cases (domain, thread_key, ask_hash, source_event) VALUES ('synthetic', 't1', '\\x01', ${e?.id ?? null}) RETURNING id`;
      const [s] = await sql<{ id: string }[]>`
        INSERT INTO sessions (tree_id, agent_id, domain, origin_channel, token_hash, budget_tokens, expires_at, case_id)
        VALUES (uuidv7(), 'cos', 'synthetic', 'event', ${Buffer.alloc(32, 2)}, 0, now() + interval '1 hour', ${c?.id ?? null}) RETURNING id`;
      await sql`INSERT INTO commitments (side, text, dated, domain, case_id) VALUES ('me', 'send the notes', false, 'synthetic', ${c?.id ?? null})`;
      for (const task of ['case.open', 'cos.case', 'propose', 'notify', 'qread']) {
        await sql`INSERT INTO jobs (task, payload) VALUES (${task}, ${sql.json({ event_id: e?.id ?? null })})`;
      }

      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '0032'));
      for (const t of ['cases', 'case_transitions', 'case_state_edges', 'content_specs']) {
        expect(await sql`SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = ${t}`).toEqual([]);
      }
      const cols = await sql<{ table_name: string }[]>`
        SELECT table_name FROM information_schema.columns WHERE column_name = 'case_id' AND table_schema = 'public' ORDER BY 1`;
      expect(cols.map((r) => r.table_name)).toEqual([]); // agent_messages went with consults (0033, D-331)
      expect(await sql`SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'agent_messages'`).toEqual([]);
      expect(await sql`SELECT id FROM sessions`).toEqual([{ id: s?.id }]);
      expect(await sql`SELECT task FROM jobs`).toEqual([{ task: 'qread' }]);
      expect(await sql`SELECT id, status FROM agents ORDER BY id`).toEqual([{ id: 'checker', status: 'retired' },
        { id: 'cos', status: 'retired' }, { id: 'main', status: 'active' }]);
      // forget_scope and memory_import_open no longer read the dropped tables.
      expect(await sql`SELECT forget_scope('event', ${e?.id ?? ''}) ?| ARRAY['cases', 'agent_messages'] AS has`).toEqual([{ has: false }]);
      await expect(sql.begin((tx) => tx`SELECT memory_import_open()`)).rejects.toThrow(/has rows/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0034 (no approvals, D-332): the approval tables and card columns go; an old approval execution stays and is not live', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0033-'));
    try {
      for (const f of all.filter((f) => f < '0034')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO agents (id, role, runtime, def, def_sha) VALUES ('main', 'main', 'agent', '{}', ${'0'.repeat(64)})`;
      const [s] = await sql<{ id: string }[]>`
        INSERT INTO sessions (tree_id, agent_id, domain, origin_channel, token_hash, budget_tokens)
        VALUES (uuidv7(), 'main', 'synthetic', 'event', ${Buffer.alloc(32, 3)}, 0) RETURNING id`;
      const [p] = await sql<{ id: string }[]>`
        INSERT INTO proposals (session_id, agent, what, why, recommend, semantics, bundle_hash, card_text, rendered_hash,
                               status, dedup_key, expires_at, respond_by)
        VALUES (${s?.id ?? null}, 'main', 'w', 'y', 'r', 'all_or_nothing', ${Buffer.alloc(32, 4)}, 'card', ${Buffer.alloc(32, 5)},
                'approved', ${Buffer.alloc(32, 6)}, now(), now()) RETURNING id`;
      const [a] = await sql<{ id: string }[]>`
        INSERT INTO actions (proposal_id, session_id, type, type_version, params, derived, domain, seq, action_hash, decision,
                             decision_trace, status)
        VALUES (${p?.id ?? null}, ${s?.id ?? null}, 'chat.send', 1, '{}', '{}', 'synthetic', 0, ${Buffer.alloc(32, 7)},
                'needs_approval', '[]', 'succeeded') RETURNING id`;
      const [ap] = await sql<{ id: string }[]>`
        INSERT INTO approvals (proposal_id, bundle_hash, approved_action_ids, rendered_hash, channel, expires_at)
        VALUES (${p?.id ?? null}, ${Buffer.alloc(32, 4)}, ${[a?.id ?? '']}::uuid[], ${Buffer.alloc(32, 5)}, 'telegram',
                now() + interval '1 hour') RETURNING id`;
      await sql`INSERT INTO approval_uses (approval_id, action_id) VALUES (${ap?.id ?? null}, ${a?.id ?? null})`;
      await sql`INSERT INTO executions (action_id, authorization_kind, authorization_id, idem_key, status)
                VALUES (${a?.id ?? null}, 'approval', ${ap?.id ?? null}, ${Buffer.alloc(32, 8)}, 'succeeded')`;

      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '0034'));
      for (const t of ['approvals', 'approval_uses']) {
        expect(await sql`SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = ${t}`).toEqual([]);
      }
      const cols = await sql<{ c: string }[]>`
        SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public'
          AND (table_name, column_name) IN (('executions', 'authorization_id'), ('proposals', 'rendered_hash'),
            ('proposals', 'respond_by'), ('proposals', 'supersedes'), ('proposals', 'expires_at'), ('proposals', 'decided_at'))`;
      expect(cols).toEqual([]);
      expect(await sql`SELECT authorization_kind, status FROM executions`).toEqual([{ authorization_kind: 'approval', status: 'succeeded' }]);
      expect(await sql`SELECT forget_live_proposal(${p?.id ?? null}) AS live`).toEqual([{ live: false }]);
      // One live proposal per dedup key still holds.
      await expect(sql`
        INSERT INTO proposals (session_id, agent, what, why, recommend, semantics, bundle_hash, card_text, status, dedup_key)
        VALUES (${s?.id ?? null}, 'main', 'w', 'y', 'r', 'all_or_nothing', ${Buffer.alloc(32, 4)}, 'card', 'approved',
                ${Buffer.alloc(32, 6)})`).rejects.toMatchObject({ code: '23505' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('0043 (activation, D-348): a real source\'s activated_at comes from its _first_run cursor, else authorized_at; sim has none', async () => {
    const old = await freshDb({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), 'sbrain-migrations-0042-'));
    try {
      for (const f of all.filter((f) => f < '0043')) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
      await migrate(old.sql, dir);
      const sql = old.sql;
      await sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by, authorized_at)
                VALUES ('tg', 'telegram_user', '1', 'personal', ARRAY['in'], 'active', 'owner', '2026-11-20T08:00:00Z'),
                       ('sl', 'slack', 'T/U', 'work', ARRAY['in'], 'paused', 'owner', '2026-11-21T08:00:00Z')`;
      await sql`INSERT INTO source_cursors (source_id, cursor_key, value) VALUES ('tg', '_first_run', '2026-11-22 09:30:00.5+00')`;
      expect(await migrate(sql)).toEqual(all.filter((f) => f >= '0043'));
      expect(await sql`SELECT id, CASE WHEN isfinite(activated_at) THEN activated_at END AS at FROM sources ORDER BY id`).toEqual([
        { id: 'sim', at: null }, { id: 'sl', at: new Date('2026-11-21T08:00:00Z') }, { id: 'tg', at: new Date('2026-11-22T09:30:00.500Z') }]);
      // A row inserted afterwards without a date has no history.
      await sql`INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
                VALUES ('x', 'slack', 'T/V', 'work', ARRAY['in'], 'active', 'owner')`;
      expect(await sql`SELECT isfinite(activated_at) AS f FROM sources WHERE id = 'x'`).toEqual([{ f: false }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await old.drop();
    }
  });

  it('refuses an applied migration whose text changed', async () => {
    cpSync(MIGRATIONS_DIR, tmp, { recursive: true });
    appendFileSync(join(tmp, '0001_extensions.sql'), '\n-- edited\n');
    await expect(migrate(db.sql, tmp)).rejects.toThrow(/was modified/);
  });
});
