-- 0024: sessions have no expiry (D-317, owner directive 2026-12-07: no time limits on agent work). Forward-only; never
-- edit once applied. Expanding: `sessions.expires_at` becomes nullable and new sessions write NULL. A session ends by
-- `closed_at` (its run ended, boot recovery) or `revoked_at` (the owner's kill switch), never by the clock. The column
-- stays (dropping it would need a contracting migration for no benefit); older rows keep their value, which nothing
-- reads any more.
ALTER TABLE sessions ALTER COLUMN expires_at DROP NOT NULL;
