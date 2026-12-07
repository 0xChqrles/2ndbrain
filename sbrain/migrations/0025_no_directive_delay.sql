-- 0025: no directive delay (D-318, owner directive 2026-12-07: no security features or friction). Forward-only; never
-- edit once applied. A directive confirmed from Telegram enters agents' standing context (L0) at once, like one
-- confirmed from the CLI: the 24-hour wait (0014's NOT EXISTS clause, a chat-takeover delay) is gone.
CREATE OR REPLACE VIEW l0_directives AS
  SELECT c.id, c.lineage_id, c.text, c.domain, c.project_id, c.confirmed_by_action, lower(c.recorded) AS since
  FROM claims c
  WHERE c.kind = 'directive' AND c.status = 'confirmed' AND c.origin = 'owner' AND upper_inf(c.recorded);
