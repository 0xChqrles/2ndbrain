-- 0045: the gemini-plan lane (DECISIONS.md D-354; ARCHITECTURE §12.1): the owner's Google AI plan through the official
-- Antigravity CLI (`agy -p`, headless), the Writer's first rung before gemini-api. Forward-only; never edit once applied.
-- Widening only (one more value in the lane_name domain), so a code rollback needs no restore: the older code never
-- writes the new value, and a row that has it (a ledger row, a plan_windows row) is just a lane it does not list.
ALTER DOMAIN lane_name DROP CONSTRAINT lane_name_check;
ALTER DOMAIN lane_name ADD CONSTRAINT lane_name_check
  CHECK (VALUE IN ('claude-a', 'claude-b', 'claude-api', 'codex', 'gemini-api', 'gemini-plan'));
