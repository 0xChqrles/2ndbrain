-- 0048: the owner's note on a source (DECISIONS.md D-372; ARCHITECTURE §7.6). Forward-only; never edit once applied.
-- Expanding: one nullable column, which the code before it never reads; serve need not stop first.
--
-- What the owner says about a source, in their words, given to every agent that reads it (the absorb pass first): e.g.
-- "this ChatGPT account was shared with a friend and his partner; some chats are jokes". Context for the agent's
-- judgment, never a rule the code applies (the owner, 2026-12-10: trust the agents, give them the context).
ALTER TABLE sources ADD COLUMN note text CHECK (note IS NULL OR length(note) >= 1);
