-- 0003: M1 additions (issues #18, #45). Forward-only; never edit once applied.

-- Invalidation by a newer inbound message (SECURITY.md §9.5, D-123): the gate looks up the live proposals of a
-- thread on every new inbound event, so that lookup is indexed.
CREATE INDEX proposals_live_thread ON proposals (thread_key) WHERE status IN ('pending', 'approved');

-- Slack permalinks (D-114, issue #45): the connector computes a permalink for every message, normalize returns it,
-- and orch stores it here so a copy-mode card (D-115) can link to the original message.
ALTER TABLE events ADD COLUMN permalink text CHECK (permalink IS NULL OR permalink ~ '^https://');
