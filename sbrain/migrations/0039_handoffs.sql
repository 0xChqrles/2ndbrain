-- 0039: handoffs from one agent to a Project Lead (DECISIONS.md D-340; plan step 4b commit 11, P7; ORGANIZATION §6.1).
-- Forward-only; never edit once applied. Expanding only (a new table); serve need not stop first.
--
-- One row per `handoff` tool call (gate/mcp.ts validates and keys it, orch/agenttools.ts writes it): the calling
-- session's agent hands a piece of work to `to_agent` (a Project Lead) with a note. `from_thread` and `upto_message`
-- are the owner conversation the call came from (the thread of the run's owner message) and that message: the Lead's
-- pack carries the thread's turns up to it. Null for a background run (no conversation). `idem_key` is derived from the
-- calling activation and the call (D-277), so a re-run of a crashed turn writes no second row. The next thread opened
-- for the Lead, on any surface, consumes every pending row at its first turn (`consumed_by`, orch/pack.ts threadPack):
-- its frozen pack carries them. No model call at handoff. Operational state, like message_drafts: not exported; the
-- note and the turns it points to are in the thread's messages.
CREATE TABLE handoffs (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  from_agent    text NOT NULL REFERENCES agents,
  to_agent      text NOT NULL REFERENCES agents,
  session_id    uuid NOT NULL REFERENCES sessions,
  from_thread   uuid REFERENCES threads,
  upto_message  uuid REFERENCES messages,
  note          text NOT NULL CHECK (note <> ''),
  idem_key      text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  consumed_by   uuid REFERENCES threads,
  consumed_at   timestamptz,
  CHECK ((consumed_by IS NULL) = (consumed_at IS NULL)),
  CHECK ((from_thread IS NULL) = (upto_message IS NULL))
);
CREATE INDEX handoffs_pending ON handoffs (to_agent, created_at) WHERE consumed_by IS NULL;
