-- 0007: the notifier (M3, issue #27; INTERFACE.md §11.3, D-29, D-61; as built: D-184). Forward-only; never edit once
-- applied.
--
-- Every bot-originated message is a `notifications` row that orch's deterministic policy (src/orch/notifier.ts)
-- decided: its final tier, how it is delivered (`delivery`) and when (`deliver_at`). The cockpit still writes only
-- the delivery fields (delivered_at, telegram_msg_id).

-- What the policy decided, and why (`sbrain trace` and the brief read these).
ALTER TABLE notifications ADD COLUMN suggested_tier text CHECK (suggested_tier IN ('interrupt', 'decide', 'brief', 'silent'));
ALTER TABLE notifications ADD COLUMN badges text[] NOT NULL DEFAULT '{}';
ALTER TABLE notifications ADD COLUMN reason text CHECK (reason IS NULL OR length(reason) <= 120);
ALTER TABLE notifications ADD COLUMN respond_by timestamptz;
ALTER TABLE notifications ADD COLUMN sender_id uuid REFERENCES entities;
-- Plain notifications (system alerts, late consult replies, the held-items stack header, a collapse line):
-- {what, why?, recommend?}, written by code from structured facts, never by a model.
ALTER TABLE notifications ADD COLUMN body jsonb CHECK (body IS NULL OR jsonb_typeof(body) = 'object');
-- Owner-initiated items (the recap of a conversation the owner just ended) skip windows and holds.
ALTER TABLE notifications ADD COLUMN owner_initiated boolean NOT NULL DEFAULT false;
ALTER TABLE notifications ADD COLUMN system_critical boolean NOT NULL DEFAULT false;
-- A row the per-window cap collapsed points at the one line that summarized it.
ALTER TABLE notifications ADD COLUMN collapsed_into uuid REFERENCES notifications;
-- A row released from a hold is introduced by a stack header (one per release).
ALTER TABLE notifications ADD COLUMN stack_id uuid REFERENCES notifications;
-- Brief-tier rows are listed by the next daily brief, which sets this (issue #28).
ALTER TABLE notifications ADD COLUMN briefed_at timestamptz;
-- One row per (kind, dedup_key) for notifications that have no proposal, recap or claim to key on.
ALTER TABLE notifications ADD COLUMN dedup_key text CHECK (dedup_key IS NULL OR length(dedup_key) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX notifications_dedup ON notifications (kind, dedup_key) WHERE dedup_key IS NOT NULL;

-- M0–M2 rows used delivery 'now' (proposals) and 'telegram' (memory cards); both meant "push at once".
UPDATE notifications SET delivery = 'now' WHERE delivery = 'telegram';
ALTER TABLE notifications ADD CONSTRAINT notifications_delivery CHECK (delivery IN (
  'now',        -- pushed at once (an interrupt, an owner-initiated item, a decision whose respond_by needs it)
  'window',     -- batched to a decision window (deliver_at)
  'held',       -- held by a focus, meeting or off mode until deliver_at (re-decided then)
  'collapsed',  -- over the per-window card cap: summarized by one line (collapsed_into)
  'brief',      -- listed by the next daily brief
  'log'));      -- silent: logged, counted in the brief, never pushed
ALTER TABLE notifications ADD CONSTRAINT notifications_kind CHECK (kind IN (
  'proposal', 'recap', 'claim', 'system', 'consult_late', 'stack', 'collapse', 'brief', 'paused_cases'));

-- The due-delivery tick: undelivered rows whose time has come.
CREATE INDEX notifications_due ON notifications (deliver_at) WHERE delivered_at IS NULL AND delivery IN ('now', 'window', 'held');
-- Interrupts today and cards per window.
CREATE INDEX notifications_tier_at ON notifications (tier, deliver_at);

-- ───────────────────────────── feedback (INTERFACE.md §11.3 "one tap on every card") ─────────────────────────────
-- 👍 / 👎 / not needed / should have been later · not at all · sooner. Feeds precedents and the triage eval (P1).
CREATE TABLE notification_feedback (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  notification_id uuid NOT NULL REFERENCES notifications,
  verdict         text NOT NULL CHECK (verdict IN ('up', 'down', 'not_needed', 'later', 'not_at_all', 'sooner')),
  channel         text NOT NULL CHECK (channel IN ('telegram', 'cli', 'web')),
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_feedback_n ON notification_feedback (notification_id);
