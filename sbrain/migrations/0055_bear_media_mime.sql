-- 0055: a MIME type for the Bear video and audio files stored before D-443. Forward-only; never edit once applied.
-- The Bear connector names a file's type from its extension (src/conn/bear/ingest.ts, mimeOf). Before D-443 its map had
-- no video or audio entry, so those rows have no MIME type: `sbrain source files` lists them under "(no type)" and
-- `sbrain source drop-files bear --kind video` could not reach them. This fills the same eight types the connector
-- now writes, on Bear rows that have none. Data only, idempotent (a second run matches no row), and the older code
-- reads the column as it always did, so a code rollback needs no restore. Names are schema-qualified: a restore runs
-- with an empty search_path.

UPDATE public.attachments a
SET mime = CASE pg_catalog.lower(pg_catalog.substring(a.name, '\.([A-Za-z0-9]+)$'))
  WHEN 'mp4' THEN 'video/mp4' WHEN 'm4v' THEN 'video/x-m4v' WHEN 'mov' THEN 'video/quicktime' WHEN 'webm' THEN 'video/webm'
  WHEN 'mp3' THEN 'audio/mpeg' WHEN 'm4a' THEN 'audio/mp4' WHEN 'wav' THEN 'audio/wav' WHEN 'ogg' THEN 'audio/ogg' END
FROM public.sources s
WHERE s.id = a.source_id AND s.connector = 'bear' AND a.mime IS NULL
  AND pg_catalog.lower(pg_catalog.substring(a.name, '\.([A-Za-z0-9]+)$'))
      IN ('mp4', 'm4v', 'mov', 'webm', 'mp3', 'm4a', 'wav', 'ogg');
