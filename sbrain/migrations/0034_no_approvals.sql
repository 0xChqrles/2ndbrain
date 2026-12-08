-- What only served approval cards goes (DECISIONS.md D-332; plan step 4b answer A9; D-318 removed the cards).
-- Contracting: the previous code writes `proposals.rendered_hash`, `expires_at` and `decided_at`, and names
-- `authorization_id` in its executions insert; stop serve first (deploy/deploy.sh does). A code rollback past this
-- migration needs a database restore (D-257).
--
-- Since D-318 every proposal is stored `approved` with `auto` executions: nothing writes an approval, a pending card,
-- an expiry or a supersession, and no tap is bound to a card's hash. The card text stays as the record of what a
-- bundle does (`proposals.card_text`, read by `sbrain trace` and the web cockpit's `/card/<id>`).

-- 1. The approval tables and the execution's link to them. A leftover `approval` execution keeps its kind, and the
-- outbox still refuses to run it (`authorization_approval`).
DROP TABLE approval_uses;
ALTER TABLE executions DROP COLUMN authorization_id; -- its CHECK pairing it with the kind goes with it
DROP TABLE approvals;

-- 2. The card columns that bound or timed an approval.
ALTER TABLE proposals DROP COLUMN rendered_hash, DROP COLUMN respond_by, DROP COLUMN supersedes,
  DROP COLUMN expires_at, DROP COLUMN decided_at;
ALTER TABLE proposals ALTER COLUMN status SET DEFAULT 'approved';

-- 3. One live proposal per dedup key: no proposal is `pending` any more.
DROP INDEX one_live_per_case_rev;
CREATE UNIQUE INDEX one_live_proposal ON proposals (dedup_key) WHERE status = 'approved';

-- 4. forget: a card that can still lead to an effect is an approved bundle with a member not started yet.
CREATE OR REPLACE FUNCTION forget_live_proposal(p_id uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN EXISTS (SELECT 1 FROM proposals p WHERE p.id = p_id AND p.status = 'approved'
                   AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status = 'approved'));
