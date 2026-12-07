-- 0027: ingestion reads everything (D-321, owner directive 2026-12-07: no limitations, no capping). Forward-only; never
-- edit once applied. Data only: the `sender_quota` owner setting (D-189) is gone with the Q-read quota, so its row is
-- deleted. The previous code reads a missing row as its default quota, so a code rollback needs no restore.

DELETE FROM owner_settings WHERE key = 'sender_quota';
