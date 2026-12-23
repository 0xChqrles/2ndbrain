-- 0057: what the door reads of the owner's settings (DECISIONS.md D-449). The phone door's database login may read a few
-- tables (deploy/door/grants.sql, run by every deploy); of owner_settings it gets this one value, never the table.
-- Forward-only; never edit once applied. Names are schema-qualified: a restore runs with an empty search_path.

CREATE VIEW public.door_owner_zone AS
  SELECT (SELECT value #>> '{}' FROM public.owner_settings WHERE key = 'time_zone') AS zone,
    coalesce((SELECT value ->> 'level' = 'hard' FROM public.system_flags WHERE key = 'halt'), false) AS halted;
