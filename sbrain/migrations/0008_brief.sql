-- 0008: the daily brief (M3, issue #28; INTERFACE.md §11.5, D-62, D-63; as built: D-190 to D-194). Forward-only;
-- never edit once applied.
--
-- One brief per owner-local date. Orch selects and words it deterministically (src/orch/brief.ts), stores the exact
-- text and its hash, and hands it to the notifier as a `brief` notification (dedup_key `brief:<id>`). Every button
-- on it names one numbered item and is bound to the brief's rendered hash, like a card (D-19).

CREATE TABLE briefs (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  local_date    date NOT NULL UNIQUE,                                         -- the owner-local day it is for
  time_zone     text NOT NULL,
  -- What it covers: from the previous brief (or 24 h before) to `built_at`, on the gate clock (event times) …
  since         timestamptz NOT NULL,
  built_at      timestamptz NOT NULL,
  -- … and on the database clock, for rows stamped by it (ledger, jobs).
  since_db      timestamptz NOT NULL,
  card_text     text NOT NULL CHECK (length(card_text) BETWEEN 1 AND 3900),
  rendered_hash bytea NOT NULL CHECK (length(rendered_hash) = 32),             -- sha256(card_text)
  counts        jsonb NOT NULL DEFAULT '{}',                                  -- the numbers the text shows
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- The numbered items a button can act on. An item is decided once (`outcome`); a second tap is refused.
CREATE TABLE brief_items (
  brief_id      uuid NOT NULL REFERENCES briefs,
  n             smallint NOT NULL CHECK (n BETWEEN 1 AND 99),
  kind          text NOT NULL CHECK (kind IN ('decision', 'new_commitment', 'ask', 'confirmable')),
  proposal_id   uuid REFERENCES proposals,
  claim_id      uuid REFERENCES claims,
  commitment_id uuid REFERENCES commitments,
  event_id      uuid REFERENCES events,
  ask_index     smallint CHECK (ask_index IS NULL OR ask_index BETWEEN 0 AND 9),
  outcome       text CHECK (outcome IS NULL OR outcome IN ('confirmed', 'rejected', 'handled', 'skipped')),
  decided_at    timestamptz,
  PRIMARY KEY (brief_id, n),
  CHECK ((kind = 'decision') = (proposal_id IS NOT NULL)),
  CHECK ((kind IN ('new_commitment', 'confirmable')) = (claim_id IS NOT NULL)),
  CHECK ((kind = 'ask') = (event_id IS NOT NULL AND ask_index IS NOT NULL))
);
CREATE INDEX brief_items_claim ON brief_items (claim_id) WHERE claim_id IS NOT NULL;
CREATE INDEX brief_items_ask ON brief_items (event_id, ask_index) WHERE event_id IS NOT NULL;
