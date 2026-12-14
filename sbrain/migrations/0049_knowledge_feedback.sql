-- 0049: the owner's flags and corrections from the web cockpit's Knowledge section (issue #103; INTERFACE §11.1, MEMORY
-- §8.8). Forward-only; never edit once applied. Expanding only (one new table no older code reads), so a code rollback
-- needs no restore.
--
-- One row per flag or correction the owner makes in the browser (src/cockpit/web/knowledge/feedback.ts):
--   missing    recall did not bring something it should have (`query`: the question asked, `target`: what was expected)
--   incorrect  an entry, a section or a claim says something wrong; a correction made in place is one too
--   stale      an entry is out of date
--   identity   the owner's statement about who a profile is (D-391: identity changes need a cited owner statement; the
--              flag is that statement, it edits no binding)
-- A flag is routed through the existing workflow: a dated line under "## To check" of MEMORY.md (or of the project's
-- PROJECT.md), committed as the owner's edit, which the curator processes (D-346). It stays `pending` until that line is
-- gone at HEAD, then becomes `applied` (derived from the repository, on view). A correction is `applied` at once:
-- `result` names the commit (a section) or the superseding claim (a claim). `dismissed` is reserved for the owner
-- withdrawing a flag.
-- Not exported: the flag's words live on in the knowledge repository (its To check line, its commit), which the export's
-- bundle carries [ASSUMPTION: the row is the host's bookkeeping of the routing, like the pack]. Forget redacts the
-- texts that show a forgotten fragment or name a forgotten id (gate/forget.ts), as it does the notes.
CREATE TABLE knowledge_feedback (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  kind        text NOT NULL CHECK (kind IN ('missing', 'incorrect', 'stale', 'identity')),
  -- `path#section`, a path, or a claim, event or message id
  target      text NOT NULL CHECK (length(target) >= 1),
  -- the commit the owner was reading (null: none shown)
  revision    text,
  -- the recall question, for `missing`
  query       text,
  -- the owner's words
  note        text,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'dismissed')),
  -- the routing (`index`, `commit` of the To check line) and the outcome (`commit`, `claim`, `processed_head`)
  result      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(result) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  applied_at  timestamptz,
  CHECK ((status = 'pending') = (applied_at IS NULL)),
  CHECK (note IS NOT NULL OR query IS NOT NULL)
);
CREATE INDEX knowledge_feedback_status ON knowledge_feedback (status, created_at);

-- Whether a text shows one of forget's fragments (whitespace runs collapsed, lower case, as redact_lines matches them,
-- D-212). gate/forget.ts redacts the feedback rows with it.
CREATE FUNCTION forget_shows(t text, frags text[]) RETURNS boolean LANGUAGE sql IMMUTABLE
  RETURN t IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(frags) f WHERE strpos(lower(regexp_replace(t, '\s+', ' ', 'g')), f) > 0);
