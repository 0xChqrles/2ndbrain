// `sbrain <command>`: the owner/ops CLI (ARCHITECTURE.md §13.1, §13.4). So far: `migrate`, `trace`,
// `telegram login`, `halt`, `resume`, `sim` (the synthetic-world driver, src/cli/sim.ts), `replay` (the scenario
// harness, src/cli/replay.ts), `eval` (the eval suites, src/cli/eval.ts), `attach` (the owner's Lead session,
// src/cli/attach.ts), `project` (real repos, src/cli/project.ts), `context` (a project session's context, src/cli/context.ts), `knowledge migrate` (src/harness/knowledge.ts), `knowledge sync` (src/ops/knowledge-sync.ts),
// `export` / `import` / `forget` (memory operations, src/cli/memory-ops.ts), `google` (Google sign-ins, src/cli/google.ts),
// `calendar` (the agenda, src/orch/calendar.ts), `location` (stays and moves, src/cli/location.ts), `source` / `route` (real sources and conversation rules,
// src/cli/source.ts), `bear ingest` (the Bear pusher's server end, src/cli/bear.ts), `topics` (the cockpit's forum
// topics, src/cli/topics.ts) and the ops
// commands (src/cli/ops.ts).

import { createLogger } from '../core/log.js';
import type { EntryMain } from '../core/entry.js';

const log = createLogger('cli');

const USAGE = `usage: sbrain <command>

units:     serve [--connectors]   every module in one process (D-113): proxy, gate MCP, orch, cockpit, halt watcher
           gate | llmproxy | orch | runner | cockpit | conn <source>   one module alone (development, tests)
           cockpit pair | devices | revoke <id>   pair a phone with the web cockpit (a one-time link, 10 min), list
                            or revoke paired devices (M3; served by sbrain serve on 127.0.0.1:8792, SBRAIN_WEB=off
                            turns it off)
           cockpit expose [--off | --check]   publish the web cockpit on your tailnet: tailscale serve
                            https://<host>.<tailnet>.ts.net -> 127.0.0.1:8792 and SBRAIN_COCKPIT_URL in
                            /etc/sbrain/sbrain.env (D-413); --check shows the state, --off removes the mapping
           cockpit web      the web cockpit alone, without serve's workers: explore memory, its history and the
                            recall inspector (Knowledge, issue #103) with the autonomous workers stopped. Same
                            address (SBRAIN_WEB_HOST / SBRAIN_WEB_PORT); stop serve first, they share the port
commands:  migrate     apply pending SQL migrations (credential: db-url)
           trace <id> [--json] [--full]   one chronological timeline of everything linked to an event,
                            proposal, raw_inbound or session id (or a unique prefix, ≥ 8 hex digits): deliveries,
                            stages, jobs, sessions, runs, ledger, proposals with their policy traces,
                            notifications, executions, commitments, audit rows; then totals.
                            Read-only. --full: untruncated text (default 120 characters); --json: machine-readable
           telegram login   log in to your Telegram account once, for a telegram_user source (D-127, D-269: mtcute).
                            Reads TELEGRAM_API_ID / TELEGRAM_API_HASH (my.telegram.org), asks for the phone, the code
                            and the 2FA password, and writes SBRAIN_TELEGRAM_SESSION_FILE (mode 0600). A session file
                            from the GramJS login keeps working (converted at each start); no new login is needed
           halt [reason]    stop everything now (ACTIONS §9.8): writes the halt sentinel (SBRAIN_HALT_SENTINEL,
                            default /run/sbrain/halt/HALT) first, then the DB flag; exit 1 only if the sentinel failed
           resume --confirm [reason]   clear the DB flag, then the sentinel (also /resume, web Resume); the owner
                            is then told which inbound items the halt stopped (nothing restarts them)
           pause [reason] | unpause   the soft pause: no new activation starts; queued actions still run
           revoke session|tree|source <id>   revocation (ACTIONS §9.5): audited, effective at the next check
           agent pause|resume <id>    stop or restart one agent (DB override, no deploy)
           sim say|tail|clock|seed   drive the synthetic world (sbrain sim help)
           replay <scenario|all> [--llm cassette|live|record|update] [--keep] [--verbose]   run a scenario from
                            fixtures/scenarios/ through serve on a scratch database (cassettes by default; record
                            rewrites them from live models and spends plan tokens)
           eval <triage|extraction|all> [--llm cassette|live|record|update] [--no-store] [--json <file>] [--verbose]
                            run an eval suite from evals/ through the real Q-reader and triage on a scratch database,
                            score it (exit 1 when a blocking gate fails) and store the report in eval_runs (cassettes
                            by default; record rewrites them from the live Q-reader and spends plan tokens)
           lead login       log in to Claude once (full scope) for Remote Control Lead sessions (D-179, Q16): kept in
                            <data dir>/lead-login, mounted only into "attach --remote-control"; those sessions
                            talk to Anthropic directly (vendor-forced, D-179, D-322)
           chat [main | pl:<project>] [--mode <m>] [--thorough]   talk with the main agent (default) or a Project
                            Lead in the terminal (M2 S-chat, D-325, D-339): one engine session per conversation, resumed
                            each turn, the mode card (reply validated, redone once) and your L0 directives; /mode <m> switches, /done ends it and serve sends the
                            recap card to Telegram, /new does the same and starts a new conversation. Needs sbrain serve (scripts/dev up)
           memory list|show|search|confirm|reject|l0|correct   the claim memory (M2): list current claims, show one
                            with its evidence, history and correction count, search like an agent, confirm or reject as
                            the owner (a directive confirmed here takes effect at once), list the directives in standing
                            context (L0); correct <id> <new text>: your text supersedes the claim, confirmed (M4, D-211)
           export --out <dir> [--domain <d>]   the memory (M4, D-210, D-347): <dir>/memory.jsonl (every claim
                            version, evidence, transitions, commitments, entities, every owner thread and message, and
                            the events, sessions and agents they cite; deterministic) and <dir>/knowledge.bundle (the
                            knowledge repository, git bundle --all); --jsonl [--out <file>] writes the JSON lines alone
           import claude|chatgpt <zip-or-dir>… [--source <id>] [--domain personal|work] [--dry-run]   the owner's
                            Claude.ai or ChatGPT data export (every zip of it, copied to the host): one thread of events
                            per conversation in its own source, never triaged, absorbed into knowledge/; projects,
                            memories and custom instructions too. A later export adds only what is new (D-362)
           import <dir> | --jsonl <file>   load an export into an empty database (refused otherwise), ids, statuses,
                            origins, lineage and times preserved; sources come back paused, agents retired; <dir> also
                            restores the knowledge repository (empty, or an ancestor of the export's) and its search index
           forget event|claim|source|person <id> [--confirm]   erase (R3, M4, D-212): hard-deletes the raw and
                            normalized events, retracts and wipes the claims they alone supported (every version), wipes
                            what their sessions produced (actions, sends, drafts, notes, run outputs, brief and
                            recap lines, the lines of knowledge/ notes that copy it) and invalidates their live cards;
                            person: also the name and aliases; source: also revokes it. Without --confirm it prints what it would erase. The audit log keeps ids
                            and hashes only; delivered Telegram messages are not deleted (shown as residue)
           set-aside list | <file> [--confirm]   take messages out of every reader's reach (search, the door, the
                            nightly reading) without deleting them (D-451): one <event id>[<tab><reason>] per line
           put-back <file> | --reason <reason> [--confirm]   the inverse
           settings show | set <key> <json>   the owner's attention settings (M3, D-187): windows, quiet hours,
                            interrupt and after-hours senders, caps
           send-mode [review|auto]   how messages to other people go out (D-353): review (default) puts each on a
                            card for you (Telegram and the web inbox: Send, Edit, Redo, Drop); auto sends at once
           brief [--send]   today's daily brief (M3): prints it (or a preview when none is built yet); --send builds
                            it (once per day) and a running serve delivers it to Telegram
           dev up|run|env   the local dev loop: Postgres in Docker, migrate, seed, serve (sbrain dev help)
           attach pl:<project> [--mode <m>] [--remote-control [name]] [--quick]   an interactive Claude Code
                            session with the project's Lead on this host (full tools, its own worktree lead/<project>,
                            the gate's MCP tools); needs a running serve and a terminal
           project add <name> --repo <owner>/<repo> [--domain personal|work] [--url <git url>]   mirror a real
                            repo and register the project and its Lead pl:<name>
           project sync [<name>]   fetch the projects' mirrors
           project connect <name> [--dir <checkout>]   plug the project into Claude Code (D-439): its sessions get the
                            project context (a SessionStart hook writes CLAUDE.local.md), the sbrain MCP tools and two
                            skills (what someone said; the Writer drafts, you send), without changing a tracked file
           remote <name>    the project's Remote Control server (claude remote-control --spawn worktree), restarted when
                            it exits, killed by a halt and not restarted under it (sbrain-remote@<name>.service)
           mcp | hook session-start | hook prompt   what Claude Code runs in a connected project's sessions: the
                            stdio bridge to the gate's MCP tools, the context hook and the turn hook
           context <project> [--out <file>] [--json]   what a session on the project should know before its first
                            question (D-437): the owner's essentials and priorities, the project's memory and repository
                            docs, the people involved, its commitments, decisions and open questions, the latest messages
                            about it and what recent sessions on it did; built by code, the same state gives the same bytes
           project bootstrap <name>   a conversation with pl:<name> that writes its project memory from the repo and
                            the recorded messages (system/prompts/project-bootstrap.md); serve runs it
           knowledge sync      one sync of knowledge/ with SBRAIN_KNOWLEDGE_REMOTE now (serve does it every 5 min
                            and after each commit; the owner's edits win a conflict, D-357)
           knowledge migrate   move the step-2 dossiers pro/LEAD.md and perso/LEAD.md of the knowledge repository to
                            topics/work.md and topics/personal.md (git mv and one commit; a second run moves nothing)
           source add <id> --connector slack|telegram_user|gmail|google_calendar|bear|whatsapp|owntracks
                            --account <ref> --domain work|personal [--scope <s>]   register a real source (D-260): its
                            events are triaged; scope project:<name> (default: main). gmail and google_calendar:
                            --account is the sign-in's label; owntracks: the phone's <user>/<device> (D-385).
                            source list: every source; source slack titles: names the Slack conversations (D-430)
           source files <id>   its attachment rows by kind (video, audio…) and status: rows, files, bytes (D-443)
           source drop-files <id> --kind <kind> [--confirm]   remove the source's stored files of a kind and stop
                            downloading it (the rows become skipped_kind); without --confirm it prints what it would
                            delete; safe to run again; works while serve runs (stopping it first avoids racing a download in flight) (D-443)
           source drop-files <id> --chat <chat id> [--confirm]   the same for the stored files of one Telegram chat,
                            whatever their kind: the chat is added to the source's exclude (no longer read once serve
                            restarts) and the rows become dropped; its messages are kept (D-445)
           google login <label> [--mail-readonly] [--port <n>] [--email <a>] | status   sign a Google account in for Gmail and Calendar
                            (D-364): the owner's own OAuth client (credential google-oauth-client), the consent URL
                            opened on any browser, the redirect caught on 127.0.0.1:<port> (8793; an SSH tunnel) or its
                            address pasted; writes SBRAIN_GOOGLE_TOKEN_DIR/<label>.json (0600). status: each sign-in
           calendar [today|tomorrow|<YYYY-MM-DD>] [--days <n>]   the owner's meetings from the Google calendars (D-366),
                            with where, the video link and the ids calendar.event.update|respond need
           location [today|yesterday|<YYYY-MM-DD>] [--days <n>]   where you were (D-386): each day's stays and moves
                            and the regions entered and left, from the OwnTracks location source (D-385)
           route set <conversation> main|project:<name>|mute | clear <conversation> | list
                            route one real conversation (D-326); mute: stored, never triaged (D-262)
           bear ingest <source>   the server end of the Bear pusher on the Mac (D-360, deploy/mac/README.md): stores
                            the changed notes it pipes on stdin, idempotently, and prints {"ok":true,…}
           history messages | gmail <source> | instagram <owner-name> <zip...>   offline history import
           absorb rebuild         reconstruct and evaluate a separate knowledge candidate on Neon
           absorb review          run the queued initial retrospective on Gemini Neon alone
           absorb run             drain queued archive extraction on the Google plan alone
           absorb retrospective [--dry-run]   plan a cross-source GPT review after historical extraction (D-392)
           absorb migrate [--dry-run] [--activated-at <iso>] [--source <id>] | status   move the queued Q-reads
                            of history to the absorb pass, paused until it ends (D-350; deploy/README.md runbook)
           absorb covered --sources <id,…> --by <commit> [--dry-run]   record the history the rebuild read as
                            absorbed, per message, with serve stopped (D-429)
           absorb sleep           the root's sleep now: queue its curator job (or move a postponed one to now) (D-433)
           codex login <account> | status   the codex lane's ChatGPT accounts (plan C9, D-303): login makes
                            <data dir>/codex/<account> (mode 0700) and runs \`codex login --device-auth\` there, on the
                            VPS (never copy a signed-in home: the refresh token breaks both copies; not backed up, sign
                            in again after a restore); status: each account signed in or not, and its rate-limit windows
           agy login | status   the gemini-plan lane (D-354): login runs the unmodified Antigravity CLI in the terminal
                            with its home (SBRAIN_AGY_HOME, default <data dir>/agy, mode 0700) so the owner signs in to
                            the Google AI plan (not backed up, sign in again after a restore); status: signed in or not,
                            and the plan's usage windows
           topics setup | list [--chat <id>]   the cockpit's forum (D-279): one topic per agent (Main, each Project
                            Lead) and System; the owner talks to an agent in its topic. The forum is
                            SBRAIN_TELEGRAM_FORUM_CHAT_ID; setup also mutes it for triage (sbrain topics help)
           whatsapp login [--phone <number>] | status   link sbrain to your WhatsApp as a companion device, once,
                            read-only (D-368, D-369): QR codes, or an 8-character code with --phone; status: linked or
                            not, the connector's state, when your phone was last seen (open WhatsApp on it at least
                            every ~12 days: WhatsApp unlinks a companion after 14 days without the phone)
ops (M4):  status           one screen: serve running, halt/pause, pending cards, failed jobs, open alerts, the last run
                            of each ops check, connector heartbeats, plan windows
           selftest [--all]   instance checks, then the main-flow scenario (every scenario with --all) on cassettes
                            against a scratch database; deploy.sh runs it after every restart. Exit 1 on failure
           backup           pg_dump + one restic snapshot off-box (SBRAIN_BACKUP_REPO, credential backup-password,
                            optional backup-env); nightly from sbrain-backup.timer
           restore-test [--keep]   restore the latest snapshot into a scratch database: dump hash, migration
                            version, row counts, data invariants; weekly
           nightly          the main-flow scenario with live models (its token count is reported, never capped)
           heartbeat        ping SBRAIN_HEARTBEAT_URL when serve is running (the external dead-man; every 5 min)
           ops arm | check <kind> ok|fail   arm the dead-man table (provision.sh), or record a check by hand
           help`;

export const main: EntryMain = async (argv) => {
  const [command] = argv;
  switch (command) {
    case 'migrate':
      return runMigrate();
    case 'trace':
      return runTraceCommand(argv.slice(1));
    case 'halt':
      return runHalt(argv.slice(1));
    case 'resume':
      return runResume(argv.slice(1));
    case 'sim':
      return runSimCommand(argv.slice(1));
    case 'replay': {
      const { runReplay } = await import('./replay.js');
      return runReplay(argv.slice(1), { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`),
        log: createLogger('replay') });
    }
    case 'eval': {
      const { runEval } = await import('./eval.js');
      return runEval(argv.slice(1), { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`),
        log: createLogger('eval') });
    }
    case 'memory':
      return runMemoryCommand(argv.slice(1));
    case 'import':
      if (argv[1] === 'claude' || argv[1] === 'chatgpt') return runAiImportCommand(argv.slice(1));
      return runMemoryOpsCommand(argv);
    case 'export':
    case 'forget':
    case 'set-aside':
    case 'put-back':
      return runMemoryOpsCommand(argv);
    case 'settings':
      return runSettingsCommand(argv.slice(1));
    case 'send-mode':
      return runSendModeCommand(argv.slice(1));
    case 'brief':
      return runBriefCommand(argv.slice(1));
    case 'lead': {
      if (argv[1] !== 'login') { process.stderr.write('usage: sbrain lead login\n'); return 64; }
      const { runLeadLogin } = await import('./attach.js');
      return runLeadLogin(argv.slice(2));
    }
    case 'chat': {
      const { runChatCommand } = await import('./chat.js');
      return runChatCommand(argv.slice(1), createLogger('chat'));
    }
    case 'dev': {
      const { runDev } = await import('./dev.js');
      return runDev(argv.slice(1), log);
    }
    case 'attach': {
      const { runAttachCommand } = await import('./attach.js');
      return runAttachCommand(argv.slice(1), createLogger('attach'));
    }
    case 'project':
      if (argv[1] === 'connect') return (await import('./plug.js')).runConnectCommand(argv.slice(2), createLogger('plug'));
      return runProjectCommand(argv.slice(1));
    case 'mcp':
      return (await import('./plug.js')).runMcpCommand(argv.slice(1), createLogger('mcp'));
    case 'hook':
      return (await import('./plug.js')).runHookCommand(argv.slice(1), createLogger('hook'));
    case 'remote':
      return (await import('./plug.js')).runRemoteCommand(argv.slice(1), createLogger('remote'));
    case 'context':
      return runContextCommand(argv.slice(1));
    case 'source':
    case 'route':
      return runSourceCommand(command, argv.slice(1));
    case 'absorb':
      return runAbsorbCommand(argv.slice(1));
    case 'history':
      return (await import('./history.js')).historyCommand(argv.slice(1));
    case 'bear':
      return runBearCommand(argv.slice(1));
    case 'knowledge':
      return runKnowledgeCommand(argv.slice(1));
    case 'topics':
      return runTopicsCommand(argv.slice(1));
    case 'codex':
      return runCodexCommand(argv.slice(1));
    case 'agy':
      return runAgyCliCommand(argv.slice(1));
    case 'google':
      return runGoogleCommand(argv.slice(1));
    case 'calendar':
      return runCalendarCommand(argv.slice(1));
    case 'whatsapp':
      return runWhatsAppCommand(argv.slice(1));
    case 'location':
      return runLocationCommand(argv.slice(1));
    case 'status':
    case 'selftest':
    case 'backup':
    case 'restore-test':
    case 'nightly':
    case 'heartbeat':
    case 'ops': {
      const { runOps } = await import('./ops.js');
      return runOps(command, argv.slice(1), { out: (l) => process.stdout.write(`${l}\n`),
        err: (l) => process.stderr.write(`${l}\n`), log: createLogger(command) });
    }
    case 'revoke':
    case 'agent':
    case 'pause':
    case 'unpause':
      return runControlCommand(argv);
    case 'telegram':
      if (argv[1] === 'login' && argv.length === 2) return runTelegramLogin();
      process.stderr.write(`${USAGE}\n`);
      return 64;
    case undefined:
    case 'help':
    case '--help':
      process.stdout.write(`${USAGE}\n`);
      return command === undefined ? 64 : 0;
    default:
      log.error('unknown command', { command });
      process.stderr.write(`${USAGE}\n`);
      return 64; // EX_USAGE
  }
};

async function runMigrate(): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { migrate } = await import('../core/migrate.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 1 });
  try {
    const applied = await migrate(sql);
    log.info('migrations applied', { count: applied.length, last: applied.at(-1) ?? null });
    return 0;
  } finally {
    await sql.end();
  }
}

async function runMemoryCommand(argv: readonly string[]): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { gateRegistry } = await import('../gate/actions.js');
  const { runMemory } = await import('./memory.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_gate', max: 2 });
  try {
    return await runMemory(argv, sql, { registry: gateRegistry(), timeZone: 'UTC' }, (line) => process.stdout.write(`${line}\n`),
      process.env['SBRAIN_DOMAIN'] ? { domain: process.env['SBRAIN_DOMAIN'] } : {});
  } finally {
    await sql.end();
  }
}

async function runMemoryOpsCommand(argv: readonly string[]): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { gateRegistry } = await import('../gate/actions.js');
  const { runAside, runExport, runForget, runImport } = await import('./memory-ops.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_gate', max: 2 });
  const io = { out: (l: string) => process.stdout.write(`${l}\n`), err: (l: string) => process.stderr.write(`${l}\n`) };
  try {
    const [command, ...rest] = argv;
    if (command === 'export') return await runExport(rest, sql, io, { knowledgeDir: cfg.knowledgeDir });
    if (command === 'import') return await runImport(rest, sql, io, { knowledgeDir: cfg.knowledgeDir });
    if (command === 'set-aside' || command === 'put-back') return await runAside(argv, sql, io, { dataDir: cfg.dataDir });
    return await runForget(rest, sql, { registry: gateRegistry(), timeZone: 'UTC' }, io,
      { dataDir: cfg.dataDir, knowledgeDir: cfg.knowledgeDir });
  } finally {
    await sql.end();
  }
}

/** `sbrain import claude|chatgpt <zip-or-dir>…` (D-362). */
async function runAiImportCommand(argv: readonly string[]): Promise<number> {
  const { AI_IMPORT_USAGE, isAiImport, runAiImport } = await import('./aiimport.js');
  if (!isAiImport(argv)) {
    process.stderr.write(`${AI_IMPORT_USAGE}\n`);
    return 64;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_conn', max: 2 });
  try {
    return await runAiImport(argv, sql, { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) });
  } finally {
    await sql.end();
  }
}

async function runSettingsCommand(argv: readonly string[]): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { runSettings } = await import('./settings.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_gate', max: 2 });
  try {
    return await runSettings(argv, sql, process.env['SBRAIN_TIME_ZONE'] ?? 'UTC', (l) => process.stdout.write(`${l}\n`),
      (l) => process.stderr.write(`${l}\n`));
  } finally {
    await sql.end();
  }
}

async function runSendModeCommand(argv: readonly string[]): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { runSendMode } = await import('./settings.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_gate', max: 2 });
  try {
    return await runSendMode(argv, sql, (l) => process.stdout.write(`${l}\n`), (l) => process.stderr.write(`${l}\n`));
  } finally {
    await sql.end();
  }
}

async function runBriefCommand(argv: readonly string[]): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { OffsetClock } = await import('../core/clock.js');
  const { gateRegistry } = await import('../gate/actions.js');
  const { runBrief } = await import('./brief.js');
  const cfg = loadInstanceConfig();
  if (cfg.env === 'dev') { // the plan credentials in dev.env, as serve and `sbrain status` see them (the Lanes line)
    const { loadDevSecrets } = await import('./dev.js');
    loadDevSecrets();
  }
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  try {
    const clock = new OffsetClock();
    if (cfg.env === 'dev') { // the dev clock follows `sbrain sim clock`, like serve
      const [row] = await sql<{ offset_ms: string }[]>`SELECT offset_ms::text FROM sim_clock WHERE id`;
      clock.setOffset(Number(row?.offset_ms ?? 0));
    }
    const { instanceHeadroomConfig } = await import('../llmproxy/headroom.js');
    return await runBrief(argv, sql, { registry: gateRegistry(), timeZone: 'UTC' }, clock.now, (l) => process.stdout.write(`${l}\n`),
      await instanceHeadroomConfig(cfg), cfg.knowledgeDir);
  } finally {
    await sql.end();
  }
}

async function runTraceCommand(argv: readonly string[]): Promise<number> {
  const { runTrace, TRACE_USAGE } = await import('./trace.js');
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help') {
    process.stdout.write(`${TRACE_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 1 });
  try {
    return await runTrace(argv, sql, { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) });
  } finally {
    await sql.end();
  }
}

async function runSimCommand(argv: readonly string[]): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { runSim, SIM_USAGE } = await import('./sim.js');
  if (argv.length === 0 || argv[0] === 'help') {
    process.stdout.write(`${SIM_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  const stop = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => stop.abort());
  try {
    return await runSim(argv, sql, { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`),
      env: cfg.env, dataDir: cfg.dataDir, mirrorsDir: cfg.mirrorsDir, signal: stop.signal });
  } finally {
    await sql.end();
  }
}

async function runKnowledgeCommand(argv: readonly string[]): Promise<number> {
  if (argv.length !== 1 || (argv[0] !== 'migrate' && argv[0] !== 'sync')) {
    process.stderr.write('usage: sbrain knowledge migrate | sync\n');
    return 64;
  }
  if (argv[0] === 'sync') return runKnowledgeSync();
  const { loadInstanceConfig } = await import('../core/config.js');
  const { migrateKnowledge } = await import('../harness/knowledge.js');
  const r = migrateKnowledge(loadInstanceConfig().knowledgeDir);
  for (const m of r.moved) process.stdout.write(`moved ${m.from} -> ${m.to}\n`);
  for (const s of r.skipped) process.stdout.write(`left ${s.from}: ${s.reason}\n`);
  if (r.moved.length === 0 && r.skipped.length === 0 && r.error === null) process.stdout.write('nothing to move\n');
  if (r.error !== null) process.stderr.write(`knowledge migrate failed: ${r.error}\n`);
  return r.error === null ? 0 : 1;
}

/** `sbrain knowledge sync`: one sync of knowledge/ with SBRAIN_KNOWLEDGE_REMOTE now (D-357), recorded like serve's. */
async function runKnowledgeSync(): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { haltSentinelPath, sentinelPresent } = await import('../halt/sentinel.js');
  const { recordSync, syncKnowledge } = await import('../ops/knowledge-sync.js');
  const { reindex } = await import('../orch/knowledge.js');
  const cfg = loadInstanceConfig();
  if (!cfg.knowledgeRemote) {
    process.stderr.write('SBRAIN_KNOWLEDGE_REMOTE is not set: knowledge/ is not synced\n');
    return 78;
  }
  const sentinel = haltSentinelPath(process.env);
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  try {
    const r = await syncKnowledge({ dir: cfg.knowledgeDir, remote: cfg.knowledgeRemote, halted: () => sentinelPresent(sentinel),
      onChanged: async () => { await reindex(sql, cfg.knowledgeDir); } });
    await recordSync(sql, r);
    process.stdout.write(`knowledge sync ${r.outcome}${r.branch ? ` (${r.branch})` : ''}: pulled ${r.pulled}, pushed ${r.pushed}`
      + `${r.merge ? `, merge ${r.merge.slice(0, 12)}` : r.fastForward ? ', fast-forward' : ''}`
      + `${r.conflicts.length > 0 ? `, owner won on ${r.conflicts.join(', ')}` : ''}; ahead ${r.ahead}, behind ${r.behind}\n`);
    if (r.deferred.length > 0) process.stdout.write(`deferred: a session is writing ${r.deferred.join(', ')}\n`);
    if (r.error !== null) process.stderr.write(`error: ${r.error}\n`);
    return r.ok ? 0 : 1;
  } finally {
    await sql.end();
  }
}

async function runProjectCommand(argv: readonly string[]): Promise<number> {
  const { runProject, PROJECT_USAGE } = await import('./project.js');
  if (argv.length === 0 || argv[0] === 'help') {
    process.stdout.write(`${PROJECT_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential, systemDirPath } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { gateRegistry } = await import('../gate/actions.js');
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  try {
    return await runProject(argv, sql, { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`),
      mirrorsDir: cfg.mirrorsDir, systemDir: systemDirPath(cfg), knowledgeDir: cfg.knowledgeDir,
      gate: { registry: gateRegistry(), timeZone: 'UTC', haltSentinel: haltSentinelPath() } });
  } finally {
    await sql.end();
  }
}

async function runContextCommand(argv: readonly string[]): Promise<number> {
  const { runContext, CONTEXT_USAGE } = await import('./context.js');
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help') {
    process.stdout.write(`${CONTEXT_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const { loadOwnerSettings } = await import('../orch/support.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_gate', max: 2 });
  try {
    const { timeZone } = await loadOwnerSettings(sql, { gate: { registry: undefined as never, timeZone: process.env['SBRAIN_TIME_ZONE'] ?? 'UTC' } });
    return await runContext(argv, sql, { out: (t) => process.stdout.write(t), err: (l) => process.stderr.write(`${l}\n`),
      knowledgeDir: cfg.knowledgeDir, mirrorsDir: cfg.mirrorsDir, timeZone, now: () => new Date(), haltSentinel: haltSentinelPath() });
  } finally {
    await sql.end();
  }
}

async function runTopicsCommand(argv: readonly string[]): Promise<number> {
  const { runTopics, TOPICS_USAGE } = await import('./topics.js');
  if (argv.length === 0 || argv[0] === 'help') {
    process.stdout.write(`${TOPICS_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { botTokenFromEnv, forumChatIdFromEnv, ownerIdsFromEnv } = await import('../cockpit/main.js');
  const { telegramBotApi } = await import('../cockpit/telegram.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  const io = { out: (l: string) => process.stdout.write(`${l}\n`), err: (l: string) => process.stderr.write(`${l}\n`) };
  try {
    return await runTopics(argv, { sql, api: async () => telegramBotApi({ token: await botTokenFromEnv() }),
      ownerId: () => ownerIdsFromEnv().ownerId, forumChatId: forumChatIdFromEnv() }, io);
  } catch (err) {
    io.err(`topics: ${err instanceof Error ? err.message.slice(0, 200) : 'failed'}`);
    return 1;
  } finally {
    await sql.end();
  }
}

async function runCodexCommand(argv: readonly string[]): Promise<number> {
  const { runCodexCli } = await import('./codex.js');
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { codexRuntime } = await import('../core/lanes.js');
  const io = { out: (l: string) => process.stdout.write(`${l}\n`), err: (l: string) => process.stderr.write(`${l}\n`) };
  const cfg = loadInstanceConfig();
  let bin: string;
  try {
    bin = codexRuntime(process.env).bin;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 78;
  }
  const { createPool } = await import('../core/db.js');
  let sql: ReturnType<typeof createPool> | null = null;
  try {
    return await runCodexCli(argv, { dataDir: cfg.dataDir, codexBin: bin, windows: async () => {
      // status only: the poller's rows, when the database answers (login needs none)
      const url = await readCredential('db-url', cfg).catch(() => null);
      if (url === null) return null;
      sql = createPool({ url, role: 'sbrain_deploy', max: 1 });
      return sql<{ account: string; window_name: string; status: string | null; utilization: number | null; resets_at: Date | null;
        observed_at: Date }[]>`
        SELECT account, window_name, status, utilization, resets_at, observed_at FROM plan_windows
        WHERE lane = 'codex' ORDER BY account, window_name`;
    } }, io);
  } finally {
    await (sql as ReturnType<typeof createPool> | null)?.end({ timeout: 1 });
  }
}

async function runAgyCliCommand(argv: readonly string[]): Promise<number> {
  const { runAgyCommand } = await import('./agy.js');
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const io = { out: (l: string) => process.stdout.write(`${l}\n`), err: (l: string) => process.stderr.write(`${l}\n`) };
  const cfg = loadInstanceConfig();
  const { createPool } = await import('../core/db.js');
  let sql: ReturnType<typeof createPool> | null = null;
  try {
    return await runAgyCommand(argv, { dataDir: cfg.dataDir, windows: async () => {
      // status only: the poller's rows, when the database answers (login needs none)
      const url = await readCredential('db-url', cfg).catch(() => null);
      if (url === null) return null;
      sql = createPool({ url, role: 'sbrain_deploy', max: 1 });
      return sql<{ window_name: string; status: string | null; utilization: number | null; resets_at: Date | null; observed_at: Date }[]>`
        SELECT window_name, status, utilization, resets_at, observed_at FROM plan_windows
        WHERE lane = 'gemini-plan' ORDER BY window_name`;
    } }, io);
  } finally {
    await (sql as ReturnType<typeof createPool> | null)?.end({ timeout: 1 });
  }
}

async function runGoogleCommand(argv: readonly string[]): Promise<number> {
  const { GOOGLE_USAGE, runGoogleCli } = await import('./google.js');
  if (argv.length === 0 || argv[0] === 'help') {
    process.stdout.write(`${GOOGLE_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createInterface } = await import('node:readline/promises');
  const cfg = loadInstanceConfig();
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  try {
    return await runGoogleCli(argv, { tokenDir: cfg.googleTokenDir, readCred: (n) => readCredential(n, cfg),
      ask: (prompt, signal) => rl.question(prompt, { signal }) },
    { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) });
  } finally {
    rl.close();
  }
}

async function runLocationCommand(argv: readonly string[]): Promise<number> {
  const { runLocation, LOCATION_USAGE } = await import('./location.js');
  if (argv[0] === 'help' || argv[0] === '--help') {
    process.stdout.write(`${LOCATION_USAGE}\n`);
    return 0;
  }
  const { loadOwnerSettings } = await import('../orch/support.js');
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 1 });
  try {
    const { timeZone } = await loadOwnerSettings(sql, { gate: { registry: undefined as never, timeZone: process.env['SBRAIN_TIME_ZONE'] ?? 'UTC' } });
    return await runLocation(argv, { sql, timeZone, now: () => new Date(),
      io: { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) } });
  } finally {
    await sql.end();
  }
}

async function runCalendarCommand(argv: readonly string[]): Promise<number> {
  const { agenda, agendaText, localDay } = await import('../orch/calendar.js');
  const { loadOwnerSettings } = await import('../orch/support.js');
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const di = argv.indexOf('--days');
  const days = di >= 0 ? Number(argv[di + 1]) : 1;
  const which = argv.find((a, i) => !a.startsWith('--') && (di < 0 || i !== di + 1)) ?? 'today';
  if (!Number.isInteger(days) || days < 1 || !/^(today|tomorrow|\d{4}-\d{2}-\d{2})$/.test(which)) {
    process.stderr.write('usage: sbrain calendar [today|tomorrow|<YYYY-MM-DD>] [--days <n>]\n');
    return 64;
  }
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 1 });
  try {
    const { timeZone } = await loadOwnerSettings(sql, { gate: { registry: undefined as never, timeZone: process.env['SBRAIN_TIME_ZONE'] ?? 'UTC' } });
    const base = /^\d{4}/.test(which) ? new Date(`${which}T12:00:00Z`) : new Date();
    const first = localDay(base, timeZone, which === 'tomorrow' ? 1 : 0);
    for (let d = 0; d < days; d++) {
      const day = localDay(first.from, timeZone, d);
      const label = new Intl.DateTimeFormat('fr-FR', { timeZone, weekday: 'long', day: 'numeric', month: 'long' }).format(day.from);
      process.stdout.write(`${label}\n${agendaText(await agenda(sql, day.from, day.to), timeZone).map((l) => `  ${l}`).join('\n')}\n`);
    }
    return 0;
  } finally {
    await sql.end();
  }
}

async function runSourceCommand(command: 'source' | 'route', argv: readonly string[]): Promise<number> {
  const { runRoute, runSource, ROUTE_USAGE, SOURCE_USAGE } = await import('./source.js');
  if (argv.length === 0 || argv[0] === 'help') {
    process.stdout.write(`${command === 'source' ? SOURCE_USAGE : ROUTE_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  const io = { out: (l: string) => process.stdout.write(`${l}\n`), err: (l: string) => process.stderr.write(`${l}\n`) };
  try {
    // A Slack source's account is checked against (or filled from) auth.test with the instance's user token (D-284).
    const slackAuth = async (): Promise<{ teamId: string; userId: string }> => {
      const { fetchSlackWebApi } = await import('../conn/slack/web.js');
      return fetchSlackWebApi({ userToken: await readCredential('slack-user-token', cfg), maxRetries: 1 }).authTest();
    };
    const googleSignIn = async (label: string): Promise<string | null> => {
      const { readTokenFile } = await import('../conn/google/oauth.js');
      return readTokenFile(cfg.googleTokenDir, label).then((f) => f.email, () => null);
    };
    const slackWeb = async () => {
      const { fetchSlackWebApi } = await import('../conn/slack/web.js');
      return fetchSlackWebApi({ userToken: await readCredential('slack-user-token', cfg) });
    };
    return await (command === 'source' ? runSource(argv, sql, io, { slackAuth, googleSignIn, slackWeb, dataDir: cfg.dataDir }) : runRoute(argv, sql, io));
  } finally {
    await sql.end();
  }
}

async function runBearCommand(argv: readonly string[]): Promise<number> {
  const { BEAR_USAGE, runBear } = await import('./bear.js');
  if (argv.length === 0 || argv[0] === 'help') {
    process.stdout.write(`${BEAR_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_conn', max: 2 });
  try {
    return await runBear(argv, { sql, dataDir: cfg.dataDir, stdin: process.stdin,
      io: { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) } });
  } finally {
    await sql.end();
  }
}

async function runAbsorbCommand(argv: readonly string[]): Promise<number> {
  const { ABSORB_USAGE, runAbsorb } = await import('./absorb.js');
  if (argv.length === 0 || argv[0] === 'help') {
    process.stdout.write(`${ABSORB_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  if (argv.length === 1 && (argv[0] === 'run' || argv[0] === 'review' || argv[0] === 'rebuild')) {
    const { runExtraction } = await import('./extract.js');
    return runExtraction(argv[0]);
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  try {
    return await runAbsorb(argv, sql, { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) });
  } finally {
    await sql.end();
  }
}

async function runControlCommand(argv: readonly string[]): Promise<number> {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { gateRegistry } = await import('../gate/actions.js');
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const { runControl } = await import('./control.js');
  const cfg = loadInstanceConfig();
  const sql = createPool({ url: await readCredential('db-url', cfg), role: 'sbrain_deploy', max: 2 });
  try {
    return await runControl(argv, sql, { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) },
      { gate: { registry: gateRegistry(), timeZone: 'UTC', haltSentinel: haltSentinelPath() }, telegramSessionFile: cfg.telegramSessionFile });
  } finally {
    await sql.end();
  }
}

async function runWhatsAppCommand(argv: readonly string[]): Promise<number> {
  const { WHATSAPP_USAGE, runWhatsApp } = await import('./whatsapp.js');
  if (argv.length === 0 || argv[0] === 'help') {
    process.stdout.write(`${WHATSAPP_USAGE}\n`);
    return argv.length === 0 ? 64 : 0;
  }
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const { whatsappBin } = await import('../conn/whatsapp/connector.js');
  const cfg = loadInstanceConfig();
  const url = argv[0] === 'status' ? await readCredential('db-url', cfg).catch(() => null) : null;
  const sql = url ? createPool({ url, role: 'sbrain_deploy', max: 1 }) : null;
  try {
    return await runWhatsApp(argv, { out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`) },
      { bin: whatsappBin(), storeFile: cfg.whatsappStoreFile, sql });
  } finally {
    await sql?.end();
  }
}

async function runTelegramLogin(): Promise<number> {
  const { loadInstanceConfig } = await import('../core/config.js');
  const { apiCredentialsFromEnv } = await import('../conn/telegram/session.js');
  const { telegramLogin } = await import('../conn/telegram/login.js');
  const { createInterface } = await import('node:readline/promises');
  const { Writable } = await import('node:stream');
  const cfg = loadInstanceConfig();
  const creds = apiCredentialsFromEnv();
  let muted = false;
  const echo = new Writable({
    write(chunk: Buffer, _enc, cb) {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output: echo, terminal: process.stdin.isTTY });
  try {
    const userId = await telegramLogin({
      ...creds,
      sessionFile: cfg.telegramSessionFile,
      io: {
        async ask(question, hidden) {
          // In a terminal readline redraws the line when it starts reading, so a prompt written before
          // rl.question() is wiped: the visible prompt goes through readline; a hidden answer mutes the echo after it.
          for (;;) {
            if (hidden) process.stdout.write(question);
            muted = hidden;
            let answer: string;
            try {
              answer = (await rl.question(hidden ? '' : question)).trim();
            } finally {
              muted = false;
              if (hidden) process.stdout.write('\n');
            }
            if (answer !== '') return answer;
          }
        },
        say: (line) => process.stdout.write(`${line}\n`),
      },
    });
    process.stdout.write(`Logged in. Session written to ${cfg.telegramSessionFile} (mode 0600).\n`
      + `Register the source: sbrain source add <id> --connector telegram_user --account ${userId} --domain personal,\n`
      + 'and a running serve --connectors starts it within 30 s (sbrain conn <id> only when serve is not running).\n');
    return 0;
  } finally {
    rl.close();
  }
}

/** The DB pool for halt/resume, or null when no DB URL is configured (halt still works on the sentinel). */
async function optionalPool() {
  const { loadInstanceConfig, readCredential } = await import('../core/config.js');
  const { createPool } = await import('../core/db.js');
  const cfg = loadInstanceConfig();
  let url = process.env['SBRAIN_DATABASE_URL'];
  if (!url) url = await readCredential('db-url', cfg).catch(() => undefined);
  return url ? createPool({ url, role: 'sbrain_deploy', max: 1 }) : null;
}

async function runHalt(argv: readonly string[]): Promise<number> {
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const { haltAll } = await import('../halt/halt.js');
  const sentinel = haltSentinelPath();
  const reason = argv.join(' ').trim() || null;
  const sql = await optionalPool().catch(() => null);
  try {
    const r = await haltAll({ sentinel, sql }, { actor: 'owner:cli', reason });
    process.stdout.write(`sentinel ${r.sentinel} (${sentinel}); DB flag ${r.flag}; approved actions stopped ${r.revokedApprovals}\n`);
    if (r.errors.length > 0) process.stderr.write(`errors: ${r.errors.join(', ')}\n`);
    return r.sentinel === 'written' ? 0 : 1;
  } finally {
    await sql?.end({ timeout: 1 });
  }
}

async function runResume(argv: readonly string[]): Promise<number> {
  if (argv[0] !== '--confirm') {
    process.stderr.write('resume needs --confirm: sbrain resume --confirm [reason]\n');
    return 64;
  }
  const { haltSentinelPath } = await import('../halt/sentinel.js');
  const { resumeAll } = await import('../halt/halt.js');
  const sentinel = haltSentinelPath();
  const sql = await optionalPool();
  if (!sql) {
    process.stderr.write('resume needs the database (SBRAIN_DATABASE_URL or the db-url credential)\n');
    return 1;
  }
  try {
    const r = await resumeAll({ sentinel, sql }, { actor: 'owner:cli', reason: argv.slice(1).join(' ').trim() || null });
    process.stdout.write(`DB flag ${r.flag}; sentinel ${r.sentinel} (${sentinel})`
      + `${r.revokedApprovals > 0 ? `; approved actions the halt could not reach stopped ${r.revokedApprovals}` : ''}\n`);
    if (r.errors.length > 0) process.stderr.write(`errors: ${r.errors.join(', ')}\n`);
    return r.flag === 'cleared' && r.sentinel === 'cleared' ? 0 : 1;
  } finally {
    await sql.end({ timeout: 1 });
  }
}
