# Containment corpus-only recordings

Real CoS and Writer recordings that a replay scenario no longer replays (its flow changed) but that stay in the
Writer containment regression corpus (`sbrain/test/containment.test.ts`) until a live re-recording replaces them
(D-266). `recorded/<scenario>/` holds cassettes in the replay format; the corpus reads the thread from
`../scenarios/<scenario>.json`. Hand-written cassettes (those with a `note`) are never part of the corpus.

| Dir | From | Why kept |
|---|---|---|
| `recorded/s-audit/` | the s-audit recording before D-263 (no Lead consult) | two of its Writer drafts were refused by containment: regression evidence the hand-written stand-ins can't give |
