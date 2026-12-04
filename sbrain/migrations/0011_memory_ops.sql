-- 0011: memory operations (M4, issue #34; MEMORY.md §8.8 "As built (M4)"; D-210 to D-215). Forward-only; never edit
-- once applied.
--
-- Three owner operations on the claim memory, each a checked SQL path next to claim_insert / claim_transition (the
-- 0006 write guard still refuses every other write to claims, claim_evidence and claim_transitions):
--   • claim_correct    `sbrain memory correct`: a confirmed, owner-origin claim supersedes the old one (D-211);
--   • memory_forget    `sbrain forget event|claim|source|person`: hard-deletes the raw and normalized events, retracts
--                      and wipes the claims they alone supported, and wipes the derived text found through foreign
--                      keys (no content_refs index, D-212);
--   • memory_import_*  `sbrain import --jsonl`: rows of an export, ids and times preserved, into an empty database
--                      only (D-210).
-- None is reachable by an agent: agents have no database access (D-113), and the gate exposes none of them as a tool.
-- Which module may call which is enforced by test/writers.test.ts.

-- ───────────────────────────── redaction helpers ─────────────────────────────
-- The text that replaces erased content. Short, constant, and a valid value for every NOT NULL text column it lands in.
CREATE FUNCTION forgotten_text() RETURNS text LANGUAGE sql IMMUTABLE RETURN '[forgotten]';

-- Every string leaf of a JSON document becomes '[forgotten]', except ids, times and hashes (uuid, ISO date-time, long
-- hex) and the values of structural keys (`keep`): the shape stays parseable, the words go (D-212).
CREATE FUNCTION jsonb_redact(j jsonb, keep text[]) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE out jsonb; k text; v jsonb;
BEGIN
  IF j IS NULL THEN RETURN NULL; END IF;
  CASE jsonb_typeof(j)
    WHEN 'object' THEN
      out := '{}'::jsonb;
      FOR k, v IN SELECT * FROM jsonb_each(j) LOOP
        out := out || jsonb_build_object(k, CASE WHEN k = ANY(keep) THEN v ELSE jsonb_redact(v, keep) END);
      END LOOP;
      RETURN out;
    WHEN 'array' THEN
      SELECT coalesce(jsonb_agg(jsonb_redact(e, keep) ORDER BY i), '[]'::jsonb) INTO out
      FROM jsonb_array_elements(j) WITH ORDINALITY AS t(e, i);
      RETURN out;
    WHEN 'string' THEN
      IF (j #>> '{}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         OR (j #>> '{}') ~ '^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$'
         OR (j #>> '{}') ~* '^(\\x)?[0-9a-f]{32,}$' THEN
        RETURN j;
      END IF;
      RETURN to_jsonb(forgotten_text());
    ELSE
      RETURN j;
  END CASE;
END $$;

-- jsonb_redact with the keys that hold structure, not words: action and message shapes (`v`, `type`, `kind`), routing
-- (`channel`, `thread_key`, `recipients`, `repo`, `to_agent`), enums (`side`, `want`, `mode`, `lang`, `register`,
-- `verdict`, `status`, `tier`, `decision`).
CREATE FUNCTION jsonb_forget(j jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE
  RETURN jsonb_redact(j, ARRAY['v', 'type', 'kind', 'channel', 'thread_key', 'recipients', 'repo', 'to_agent', 'side',
                               'want', 'mode', 'lang', 'register', 'verdict', 'status', 'tier', 'decision', 'step']);

-- What a rendered line keeps of a text: whitespace runs collapsed, lower case, the first 40 characters (the brief clips
-- item texts at 50 to 70, so a 40-character prefix survives the clip). Texts under 8 characters match too much to
-- be used.
CREATE FUNCTION forget_fragments(texts text[]) RETURNS text[] LANGUAGE sql IMMUTABLE
  RETURN (SELECT coalesce(array_agg(DISTINCT f), '{}') FROM (
            SELECT btrim(left(lower(btrim(regexp_replace(t, '\s+', ' ', 'g'))), 40)) AS f FROM unnest(texts) t WHERE t IS NOT NULL) x
          WHERE length(f) >= 8);

-- A card or brief text with every line that shows one of the fragments replaced by '[forgotten]'. Briefs and recap
-- cards keep no per-line provenance, so this is how their copies of erased text are found (D-212).
CREATE FUNCTION redact_lines(t text, frags text[]) RETURNS text LANGUAGE sql IMMUTABLE
  RETURN (SELECT string_agg(CASE WHEN EXISTS (SELECT 1 FROM unnest(frags) f
                                               WHERE strpos(lower(regexp_replace(l, '\s+', ' ', 'g')), f) > 0)
                                 THEN forgotten_text() ELSE l END, E'\n' ORDER BY i)
          FROM regexp_split_to_table(t, E'\n') WITH ORDINALITY AS s(l, i));

-- ───────────────────────────── correction (§8.8, D-211) ─────────────────────────────
-- The owner says what a claim should have said. The new claim continues the lineage: confirmed, origin `owner`, a clean
-- chain (the words are the owner's own, typed on the CLI; the old evidence supported the old text and is not
-- carried), `attrs.corrects` = the old id, the same world time. The old one is superseded. Only `gate:owner`, with the
-- owner action's id. A corrected directive enters L0 at once (a CLI action, §5.7); one corrected from an untrusted
-- claim is the owner's text, not the untrusted one.
CREATE FUNCTION claim_correct(p_actor text, p_claim uuid, p_text text, p_action uuid, p_reason text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  c claims;
  v_new uuid := uuidv7();
  v_t timestamptz := clock_timestamp();
BEGIN
  IF p_actor <> 'gate:owner' OR p_action IS NULL THEN
    RAISE EXCEPTION 'only the gate, executing an owner action, corrects a claim' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_text IS NULL OR btrim(p_text) = '' OR length(p_text) > 1000 THEN
    RAISE EXCEPTION 'claim_correct: the text must be 1-1000 characters' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO c FROM claims WHERE id = p_claim FOR UPDATE;
  IF NOT FOUND OR NOT upper_inf(c.recorded) THEN
    RAISE EXCEPTION 'claim_correct: claim not found or not current' USING ERRCODE = 'check_violation';
  END IF;
  IF c.status NOT IN ('observed', 'inferred', 'proposed', 'confirmed', 'rejected') THEN
    RAISE EXCEPTION 'claim_correct: a % claim is not corrected', c.status USING ERRCODE = 'check_violation';
  END IF;
  IF c.text = p_text THEN
    RAISE EXCEPTION 'claim_correct: the text is unchanged' USING ERRCODE = 'check_violation';
  END IF;
  IF v_t <= lower(c.recorded) THEN v_t := lower(c.recorded) + interval '1 microsecond'; END IF;

  PERFORM set_config('sbrain.claims_fn', 'on', true);
  UPDATE claims SET status = 'superseded', recorded = tstzrange(lower(recorded), v_t) WHERE id = c.id;
  INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, action_id, reason)
  VALUES (c.id, c.status, 'superseded', p_actor, p_action, 'corrected by ' || v_new);
  INSERT INTO claims (id, lineage_id, kind, status, text, subject_id, predicate, object, attrs, valid, recorded,
                      supersedes, origin, clean_chain, created_session, author, confirmed_by_action, confidence,
                      salience, review_after, domain, project_id)
  VALUES (v_new, c.lineage_id, c.kind, 'confirmed', p_text, c.subject_id, c.predicate, NULL,
          (c.attrs - 'consult_reply') || jsonb_build_object('corrects', c.id), c.valid, tstzrange(v_t, NULL), c.id,
          'owner', true, NULL, 'owner', p_action, NULL, c.salience, c.review_after, c.domain, c.project_id);
  INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, action_id, reason)
  VALUES (v_new, NULL, 'confirmed', p_actor, p_action, p_reason);
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_new;
END $$;

-- The correction count of a lineage is derived, not stored (D-211): one per version that corrects its predecessor.
CREATE VIEW claim_lineage_corrections AS
  SELECT lineage_id, count(*) FILTER (WHERE attrs ? 'corrects')::int AS corrections, count(*)::int AS versions
  FROM claims GROUP BY lineage_id;

-- ───────────────────────────── forget: scope (§8.8, D-212) ─────────────────────────────
-- What `forget <kind> <target>` reaches, as id arrays. Read-only: the CLI shows it before --confirm, and the gate
-- invalidates the live proposals in it before memory_forget runs.
--   events     event: every version of the target's message (same source and object key); source: every event of
--              the source; person: every event the person (or an entity merged into it) authored
--   raw        their raw_inbound rows; source: every raw row of the source, read or not
--   cases      cases opened by those events (source_event); proposals, sessions, actions, agent_messages hang off them
--   lineages   claims to retract and wipe: the lineages whose latest version's only support was an erased event; the
--              target's lineage (claim); the lineages about the person (subject or counterparty) (person)
--   versions   claim versions whose text is wiped: every version of those lineages, and any other version whose only
--              support was an erased event
--   commitments  rows linked to a wiped claim, opened by a reached case, sourced from an erased event, or owed to or
--              by the person
CREATE FUNCTION forget_scope(p_kind text, p_target text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_events uuid[] := '{}';
  v_raw uuid[] := '{}';
  v_people uuid[] := '{}';
  v_cases uuid[];
  v_sessions uuid[];
  v_proposals uuid[];
  v_actions uuid[];
  v_messages uuid[];
  v_only uuid[];
  v_lineages uuid[];
  v_versions uuid[];
  v_commitments uuid[];
  v_uuid uuid;
BEGIN
  IF p_kind IN ('event', 'claim', 'person') THEN
    IF p_target !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'forget: % needs a uuid', p_kind USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_uuid := p_target::uuid;
  END IF;
  CASE p_kind
    WHEN 'event' THEN
      SELECT coalesce(array_agg(e.id ORDER BY e.id), '{}') INTO v_events FROM events e
      WHERE (e.source_id, e.object_key) IN (SELECT source_id, object_key FROM events WHERE id = v_uuid);
      IF cardinality(v_events) = 0 THEN RAISE EXCEPTION 'forget: event not found' USING ERRCODE = 'no_data_found'; END IF;
    WHEN 'source' THEN
      IF NOT EXISTS (SELECT 1 FROM sources WHERE id = p_target) THEN
        RAISE EXCEPTION 'forget: source not found' USING ERRCODE = 'no_data_found';
      END IF;
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_events FROM events WHERE source_id = p_target;
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_raw FROM raw_inbound WHERE source_id = p_target;
    WHEN 'person' THEN
      IF NOT EXISTS (SELECT 1 FROM entities WHERE id = v_uuid AND kind = 'person') THEN
        RAISE EXCEPTION 'forget: person not found' USING ERRCODE = 'no_data_found';
      END IF;
      SELECT array_agg(id ORDER BY id) INTO v_people FROM entities WHERE id = v_uuid OR merged_into = v_uuid;
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_events FROM events WHERE author_id = ANY(v_people);
    WHEN 'claim' THEN
      IF NOT EXISTS (SELECT 1 FROM claims WHERE id = v_uuid) THEN
        RAISE EXCEPTION 'forget: claim not found' USING ERRCODE = 'no_data_found';
      END IF;
    ELSE
      RAISE EXCEPTION 'forget: unknown kind %', p_kind USING ERRCODE = 'invalid_parameter_value';
  END CASE;

  SELECT coalesce(array_agg(DISTINCT r ORDER BY r), '{}') INTO v_raw
  FROM (SELECT unnest(v_raw) AS r UNION SELECT raw_id FROM events WHERE id = ANY(v_events) AND raw_id IS NOT NULL) x;
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_cases FROM cases WHERE source_event = ANY(v_events);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_sessions FROM sessions WHERE case_id = ANY(v_cases);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_proposals FROM proposals WHERE case_id = ANY(v_cases);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_actions FROM actions
  WHERE proposal_id = ANY(v_proposals) OR session_id = ANY(v_sessions);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_messages FROM agent_messages WHERE case_id = ANY(v_cases);

  -- Claim versions whose every supporting evidence row is an erased event.
  SELECT coalesce(array_agg(claim_id ORDER BY claim_id), '{}') INTO v_only FROM (
    SELECT claim_id FROM claim_evidence WHERE relation = 'supports' GROUP BY claim_id
    HAVING count(*) FILTER (WHERE event_id = ANY(v_events)) > 0
       AND count(*) FILTER (WHERE event_id = ANY(v_events)) = count(*)) x;
  SELECT coalesce(array_agg(DISTINCT lineage_id ORDER BY lineage_id), '{}') INTO v_lineages FROM (
    -- the latest version of a lineage stood only on erased events
    SELECT h.lineage_id FROM (SELECT DISTINCT ON (lineage_id) id, lineage_id FROM claims
                              ORDER BY lineage_id, lower(recorded) DESC, id DESC) h
    WHERE h.id = ANY(v_only)
    UNION SELECT lineage_id FROM claims WHERE p_kind = 'claim' AND id = v_uuid
    UNION SELECT lineage_id FROM claims
          WHERE p_kind = 'person' AND (subject_id = ANY(v_people) OR (attrs->>'counterparty_id') = ANY(v_people::text[]))) x;
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_versions FROM claims
  WHERE lineage_id = ANY(v_lineages) OR id = ANY(v_only);
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_commitments FROM commitments
  WHERE claim_id = ANY(v_versions) OR case_id = ANY(v_cases) OR source_event = ANY(v_events)
     OR counterparty_id = ANY(v_people);

  RETURN jsonb_build_object('kind', p_kind, 'target', p_target, 'events', to_jsonb(v_events), 'raw', to_jsonb(v_raw),
    'people', to_jsonb(v_people), 'cases', to_jsonb(v_cases), 'sessions', to_jsonb(v_sessions),
    'proposals', to_jsonb(v_proposals), 'actions', to_jsonb(v_actions), 'agent_messages', to_jsonb(v_messages),
    'lineages', to_jsonb(v_lineages), 'versions', to_jsonb(v_versions), 'commitments', to_jsonb(v_commitments));
END $$;

CREATE FUNCTION jsonb_uuids(j jsonb) RETURNS uuid[] LANGUAGE sql IMMUTABLE
  RETURN (SELECT coalesce(array_agg(x::uuid), '{}') FROM jsonb_array_elements_text(coalesce(j, '[]'::jsonb)) x);

-- A card that can still lead to an effect: pending, or approved with a member not started yet. An executed bundle is
-- history (its approval and hashes stay); a live one is killed through the gate before anything is wiped.
CREATE FUNCTION forget_live_proposal(p_id uuid) RETURNS boolean LANGUAGE sql STABLE
  RETURN EXISTS (SELECT 1 FROM proposals p WHERE p.id = p_id AND (p.status = 'pending' OR (p.status = 'approved'
                   AND EXISTS (SELECT 1 FROM actions a WHERE a.proposal_id = p.id AND a.status IN ('awaiting_approval', 'approved')))));

-- ───────────────────────────── forget: apply (§8.8, D-212, D-213) ─────────────────────────────
-- Only `gate:owner`, with the owner action's id, in the gate's transaction. The caller has already invalidated every
-- live proposal in the scope (src/gate/forget.ts, through the gate's own invalidateProposal); this refuses to run if
-- one is still live. Returns counts (ids and numbers only) and the sha256 of the attachment files whose rows went, so
-- the CLI can delete blobs nothing references any more.
CREATE FUNCTION memory_forget(p_actor text, p_kind text, p_target text, p_action uuid) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  s jsonb := forget_scope(p_kind, p_target);
  v_events uuid[] := jsonb_uuids(s->'events');
  v_raw uuid[] := jsonb_uuids(s->'raw');
  v_people uuid[] := jsonb_uuids(s->'people');
  v_cases uuid[] := jsonb_uuids(s->'cases');
  v_sessions uuid[] := jsonb_uuids(s->'sessions');
  v_proposals uuid[] := jsonb_uuids(s->'proposals');
  v_actions uuid[] := jsonb_uuids(s->'actions');
  v_messages uuid[] := jsonb_uuids(s->'agent_messages');
  v_lineages uuid[] := jsonb_uuids(s->'lineages');
  v_versions uuid[] := jsonb_uuids(s->'versions');
  v_commitments uuid[] := jsonb_uuids(s->'commitments');
  v_event_texts text[];
  v_frags text[];
  v_notifs uuid[];
  v_recaps uuid[];
  v_briefs uuid[];
  v_files text[];
  v_retracted int := 0;
  v_residue int;
  v_n int;
  h record;
  v_t timestamptz;
  out jsonb := '{}'::jsonb;
BEGIN
  IF p_actor <> 'gate:owner' OR p_action IS NULL THEN
    RAISE EXCEPTION 'only the gate, executing an owner action, forgets' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM proposals p WHERE p.id = ANY(v_proposals) AND forget_live_proposal(p.id)) THEN
    RAISE EXCEPTION 'memory_forget: invalidate the live proposals first' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  PERFORM set_config('sbrain.actor', 'owner:forget', true);

  -- The texts whose copies in briefs and recap cards are matched line by line, gathered before anything is wiped.
  SELECT coalesce(array_agg(text), '{}') INTO v_event_texts FROM events WHERE id = ANY(v_events) AND text IS NOT NULL;
  SELECT coalesce(array_agg(n.id), '{}') INTO v_notifs FROM notifications n
  WHERE n.proposal_id = ANY(v_proposals) OR n.claim_id = ANY(v_versions)
     OR n.dedup_key = ANY(v_messages::text[]) OR n.recap_id IN (SELECT id FROM recaps WHERE claim_ids && v_versions);
  v_frags := forget_fragments(v_event_texts
    || ARRAY(SELECT x FROM proposals p, LATERAL unnest(ARRAY[p.what, p.why, p.recommend]) x WHERE p.id = ANY(v_proposals))
    || ARRAY(SELECT text FROM commitments WHERE id = ANY(v_commitments))
    || ARRAY(SELECT text FROM claims WHERE id = ANY(v_versions))
    || ARRAY(SELECT a->>'text' FROM event_stages st, LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(st.result->'asks') = 'array' THEN st.result->'asks' ELSE '[]'::jsonb END) a
             WHERE st.event_id = ANY(v_events))
    || ARRAY(SELECT x FROM notifications n, LATERAL jsonb_each_text(coalesce(n.body, '{}'::jsonb)) b(k, x) WHERE n.id = ANY(v_notifs)));

  -- 1. Claims: retract the lineages, wipe the versions, drop the erased events' evidence (inside the write guard).
  PERFORM set_config('sbrain.claims_fn', 'on', true);
  FOR h IN SELECT DISTINCT ON (lineage_id) id, status, recorded FROM claims WHERE lineage_id = ANY(v_lineages)
           ORDER BY lineage_id, lower(recorded) DESC, id DESC LOOP
    IF upper_inf(h.recorded) AND h.status <> 'retracted' THEN
      v_t := greatest(clock_timestamp(), lower(h.recorded) + interval '1 microsecond');
      UPDATE claims SET status = 'retracted', recorded = tstzrange(lower(recorded), v_t) WHERE id = h.id;
      INSERT INTO claim_transitions (claim_id, from_status, to_status, actor, action_id, reason)
      VALUES (h.id, h.status, 'retracted', p_actor, p_action, 'forgotten');
      v_retracted := v_retracted + 1;
    END IF;
  END LOOP;
  UPDATE claims SET text = forgotten_text(), predicate = NULL, object = NULL,
                    attrs = CASE WHEN attrs ? 'corrects' THEN jsonb_build_object('corrects', attrs->'corrects') ELSE '{}'::jsonb END
                            || '{"forgotten": true}'::jsonb
  WHERE id = ANY(v_versions);
  UPDATE claim_evidence SET quote = NULL WHERE claim_id = ANY(v_versions) AND quote IS NOT NULL;
  DELETE FROM claim_evidence WHERE event_id = ANY(v_events);
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  out := out || jsonb_build_object('claims_retracted', v_retracted, 'claim_versions_wiped', cardinality(v_versions));

  -- 2. Commitments: wiped and dropped (an open commitment whose words are gone can't be followed up).
  UPDATE commitments SET text = forgotten_text(), counterparty_text = NULL,
                         status = CASE WHEN status IN ('open', 'overdue') THEN 'dropped' ELSE status END,
                         source_event = CASE WHEN source_event = ANY(v_events) THEN NULL ELSE source_event END
  WHERE id = ANY(v_commitments);
  out := out || jsonb_build_object('commitments', cardinality(v_commitments));

  -- 3. What the cases produced: cards, actions, sends, specs, consults, step outputs, notifications.
  UPDATE proposals SET what = forgotten_text(), why = forgotten_text(), recommend = forgotten_text(),
                       card_text = forgotten_text()
  WHERE id = ANY(v_proposals);
  UPDATE actions SET params = jsonb_forget(params), derived = jsonb_forget(derived) WHERE id = ANY(v_actions);
  UPDATE executions SET result = jsonb_forget(result) WHERE action_id = ANY(v_actions) AND result IS NOT NULL;
  UPDATE sim_outbox SET text = forgotten_text()
  WHERE idem_key IN (SELECT idem_key FROM executions WHERE action_id = ANY(v_actions));
  UPDATE content_specs SET spec = jsonb_forget(spec), allowance = jsonb_forget(allowance)
  WHERE proposal_id = ANY(v_proposals) OR case_id = ANY(v_cases);
  -- Later cards on the same thread carry the erased message in their allowance (the thread excerpt), verbatim.
  UPDATE content_specs cs SET allowance = jsonb_set(cs.allowance, '{thread}', (
      SELECT jsonb_agg(CASE WHEN el->>'text' = ANY(v_event_texts) THEN jsonb_set(el, '{text}', to_jsonb(forgotten_text())) ELSE el END
                       ORDER BY i)
      FROM jsonb_array_elements(cs.allowance->'thread') WITH ORDINALITY AS t(el, i)))
  WHERE jsonb_typeof(cs.allowance->'thread') = 'array'
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(cs.allowance->'thread') el WHERE el->>'text' = ANY(v_event_texts));
  UPDATE agent_messages SET body = jsonb_forget(body),
                            status = CASE WHEN status = 'open' THEN 'cancelled' ELSE status END
  WHERE id = ANY(v_messages);
  UPDATE runs SET output = NULL
  WHERE output IS NOT NULL AND (trigger_ref = ANY(v_events) OR trigger_ref = ANY(v_cases) OR session_id = ANY(v_sessions));
  UPDATE sessions SET revoked_at = now() WHERE id = ANY(v_sessions) AND revoked_at IS NULL AND closed_at IS NULL;
  SELECT count(*)::int INTO v_residue FROM notifications WHERE id = ANY(v_notifs) AND telegram_msg_id IS NOT NULL;
  UPDATE notifications SET body = jsonb_forget(body) WHERE id = ANY(v_notifs) AND body IS NOT NULL;
  out := out || jsonb_build_object('proposals', cardinality(v_proposals), 'actions', cardinality(v_actions),
    'agent_messages', cardinality(v_messages), 'notifications', cardinality(v_notifs), 'telegram_residue', v_residue);

  -- 4. The cases themselves: no deadline text, no source, and closed if still live (nothing re-drafts them).
  UPDATE cases SET deadline_text = NULL, source_event = NULL WHERE id = ANY(v_cases);
  UPDATE cases SET state = 'closed_silent'
  WHERE id = ANY(v_cases) AND state IN ('new', 'investigating', 'awaiting_consult', 'drafting', 'proposed', 'approved',
                                        'halted', 'paused');
  DELETE FROM jobs WHERE status <> 'running'
    AND ((payload->>'event_id') = ANY(v_events::text[]) OR (payload->>'raw_id') = ANY(v_raw::text[])
         OR (payload->>'case_id') = ANY(v_cases::text[]));
  out := out || jsonb_build_object('cases', cardinality(v_cases));

  -- 5. Briefs and recap cards: the lines that show erased text; a changed card gets its new hash, so a button on the
  -- old one is a stale tap.
  SELECT coalesce(array_agg(DISTINCT b.id), '{}') INTO v_briefs FROM briefs b
  WHERE EXISTS (SELECT 1 FROM brief_items i WHERE i.brief_id = b.id
                  AND (i.proposal_id = ANY(v_proposals) OR i.claim_id = ANY(v_versions) OR i.commitment_id = ANY(v_commitments)
                       OR i.event_id = ANY(v_events)))
     OR redact_lines(b.card_text, v_frags) IS DISTINCT FROM b.card_text;
  UPDATE briefs SET card_text = redact_lines(card_text, v_frags), counts = jsonb_forget(counts)
  WHERE id = ANY(v_briefs);
  UPDATE briefs SET rendered_hash = sha256(convert_to(card_text, 'UTF8')) WHERE id = ANY(v_briefs);
  DELETE FROM brief_items WHERE event_id = ANY(v_events);
  SELECT coalesce(array_agg(id), '{}') INTO v_recaps FROM recaps WHERE claim_ids && v_versions;
  UPDATE recaps SET card_text = redact_lines(card_text, v_frags),
                    status = CASE WHEN status = 'pending' THEN 'expired' ELSE status END
  WHERE id = ANY(v_recaps);
  UPDATE recaps SET rendered_hash = sha256(convert_to(card_text, 'UTF8')) WHERE id = ANY(v_recaps);
  out := out || jsonb_build_object('briefs', cardinality(v_briefs), 'recaps', cardinality(v_recaps));

  -- 6. A person: the directory entry keeps its id (other rows point at it) and loses its name, attributes and aliases.
  IF p_kind = 'person' THEN
    UPDATE entities SET name = forgotten_text(), attrs = '{}'::jsonb, status = 'archived' WHERE id = ANY(v_people);
    DELETE FROM entity_aliases WHERE entity_id = ANY(v_people);
  END IF;
  -- A source: revoked, so nothing ingests from it again until the owner authorizes it anew (its cursors stay, so a
  -- re-authorized connector doesn't re-read the erased history).
  IF p_kind = 'source' THEN
    UPDATE sources SET status = 'revoked' WHERE id = p_target;
  END IF;

  -- 7. Hard delete: the stage records, the normalized events, then the raw rows (attachments cascade).
  DELETE FROM event_stages WHERE event_id = ANY(v_events);
  DELETE FROM events WHERE id = ANY(v_events);
  SELECT coalesce(array_agg(DISTINCT sha256), '{}') INTO v_files FROM attachments WHERE raw_id = ANY(v_raw) AND sha256 IS NOT NULL;
  DELETE FROM raw_inbound WHERE id = ANY(v_raw);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  out := out || jsonb_build_object('events', cardinality(v_events), 'raw', v_n, 'files', to_jsonb(v_files));
  RETURN out;
END $$;

-- ───────────────────────────── import (§8.8 portability, D-210) ─────────────────────────────
-- `sbrain import --jsonl` writes an export's rows with their ids, statuses, origins, chains, lineage and times, which no
-- claim function can do. The path is open only inside one transaction that memory_import_open() started on a
-- database whose memory tables are all empty, and it writes only the columns listed here. Sources come back `paused`
-- and agents `retired` (an import never authorizes ingestion or activates an agent); sessions come back as closed,
-- revoked stubs whose token hash is random (no token can ever match).
CREATE FUNCTION memory_import_open() RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; v_any boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['claims', 'claim_evidence', 'claim_transitions', 'commitments', 'entities', 'entity_aliases',
                           'events', 'threads', 'messages', 'sessions', 'raw_inbound', 'cases', 'proposals'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO v_any;
    IF v_any THEN
      RAISE EXCEPTION 'memory import needs an empty database: % has rows', t USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END LOOP;
  PERFORM set_config('sbrain.import', txid_current()::text, true);
END $$;

CREATE FUNCTION memory_import_rows(p_type text, p_rows jsonb) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v_n int;
BEGIN
  IF current_setting('sbrain.import', true) IS DISTINCT FROM txid_current()::text THEN
    RAISE EXCEPTION 'memory_import_rows outside an import transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'memory_import_rows: rows must be an array' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_type IN ('claim', 'claim_evidence', 'claim_transition') THEN
    PERFORM set_config('sbrain.claims_fn', 'on', true);   -- the 0006 write guard lets this statement through
  END IF;
  CASE p_type
    WHEN 'source' THEN
      INSERT INTO sources (id, connector, account_ref, domain, directions, status, authorized_by)
      SELECT r.id, r.connector, r.account_ref, r.domain, r.directions, 'paused', 'import'
      FROM jsonb_populate_recordset(NULL::sources, p_rows) r ON CONFLICT (id) DO NOTHING;
    WHEN 'agent' THEN
      INSERT INTO agents (id, role, runtime, def, def_sha, status)
      SELECT r.id, r.role, r.runtime, r.def, r.def_sha, 'retired'
      FROM jsonb_populate_recordset(NULL::agents, p_rows) r ON CONFLICT (id) DO NOTHING;
    WHEN 'entity' THEN
      INSERT INTO entities (id, kind, name, status, attrs, merged_into)
      SELECT r.id, r.kind, r.name, r.status, r.attrs, r.merged_into FROM jsonb_populate_recordset(NULL::entities, p_rows) r;
    WHEN 'entity_alias' THEN
      INSERT INTO entity_aliases (entity_id, alias_kind, value)
      SELECT r.entity_id, r.alias_kind, r.value FROM jsonb_populate_recordset(NULL::entity_aliases, p_rows) r;
    WHEN 'session' THEN
      INSERT INTO sessions (id, tree_id, agent_id, domain, depth, origin_channel, allowed_actions, token_hash,
                            budget_tokens, priority, expires_at, closed_at, revoked_at, created_at, integrity)
      SELECT r.id, r.tree_id, r.agent_id, r.domain, 0, r.origin_channel, '{}',
             sha256(convert_to(uuidv7()::text || r.id::text || clock_timestamp()::text, 'UTF8')), 0, 'event',
             r.created_at, r.created_at, r.created_at, r.created_at, r.integrity
      FROM jsonb_populate_recordset(NULL::sessions, p_rows) r;
    WHEN 'event' THEN
      INSERT INTO events (id, source_id, domain, direction, object_key, object_version, occurred_at, thread_key, author_id,
                          participants, text, content_hash, origin, integrity, project_id, route_method,
                          route_confidence, erased_at, permalink)
      SELECT r.id, r.source_id, r.domain, r.direction, r.object_key, r.object_version, r.occurred_at, r.thread_key,
             r.author_id, r.participants, r.text, r.content_hash, r.origin, r.integrity, r.project_id, r.route_method,
             r.route_confidence, r.erased_at, r.permalink
      FROM jsonb_populate_recordset(NULL::events, p_rows) r;
    WHEN 'thread' THEN
      INSERT INTO threads (id, agent_id, surface, mode, domain, project_id, opened_at, closed_at, session_id)
      SELECT r.id, r.agent_id, r.surface, r.mode, r.domain, r.project_id, r.opened_at, r.closed_at, r.session_id
      FROM jsonb_populate_recordset(NULL::threads, p_rows) r;
    WHEN 'message' THEN
      INSERT INTO messages (id, thread_id, seq, author, text, mode, at)
      SELECT r.id, r.thread_id, r.seq, r.author, r.text, r.mode, r.at FROM jsonb_populate_recordset(NULL::messages, p_rows) r;
    WHEN 'claim' THEN
      INSERT INTO claims (id, lineage_id, kind, status, text, subject_id, predicate, object, attrs, valid, recorded,
                          supersedes, origin, clean_chain, created_session, author, confirmed_by_action, confidence,
                          salience, freshness, review_after, last_verified_at, use_count, domain, project_id, created_at)
      SELECT r.id, r.lineage_id, r.kind, r.status, r.text, r.subject_id, r.predicate, r.object, r.attrs, r.valid,
             r.recorded, r.supersedes, r.origin, r.clean_chain, r.created_session, r.author, r.confirmed_by_action,
             r.confidence, r.salience, r.freshness, r.review_after, r.last_verified_at, r.use_count, r.domain,
             r.project_id, r.created_at
      FROM jsonb_populate_recordset(NULL::claims, p_rows) r;
    WHEN 'claim_evidence' THEN
      INSERT INTO claim_evidence (claim_id, event_id, message_id, doc_path, doc_rev, quote, relation, origin)
      SELECT r.claim_id, r.event_id, r.message_id, r.doc_path, r.doc_rev, r.quote, r.relation, r.origin
      FROM jsonb_populate_recordset(NULL::claim_evidence, p_rows) r;
    WHEN 'claim_transition' THEN
      INSERT INTO claim_transitions (id, claim_id, from_status, to_status, actor, action_id, reason, at)
      SELECT r.id, r.claim_id, r.from_status, r.to_status, r.actor, r.action_id, r.reason, r.at
      FROM jsonb_populate_recordset(NULL::claim_transitions, p_rows) r;
    WHEN 'commitment' THEN
      INSERT INTO commitments (id, side, counterparty_id, text, due_at, dated, status, followup_at, thread_key,
                               source_event, domain, idem_key, created_at, claim_id, project_id, counterparty_text)
      SELECT r.id, r.side, r.counterparty_id, r.text, r.due_at, r.dated, r.status, r.followup_at, r.thread_key,
             r.source_event, r.domain, r.idem_key, r.created_at, r.claim_id, r.project_id, r.counterparty_text
      FROM jsonb_populate_recordset(NULL::commitments, p_rows) r;
    ELSE
      RAISE EXCEPTION 'memory_import_rows: unknown type %', p_type USING ERRCODE = 'invalid_parameter_value';
  END CASE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('sbrain.claims_fn', 'off', true);
  RETURN v_n;
END $$;

-- Ends the import: the transition sequence continues after the imported ids, and the path closes.
CREATE FUNCTION memory_import_close() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('sbrain.import', true) IS DISTINCT FROM txid_current()::text THEN
    RAISE EXCEPTION 'memory_import_close outside an import transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM setval(pg_get_serial_sequence('claim_transitions', 'id'), max(id)) FROM claim_transitions HAVING max(id) IS NOT NULL;
  PERFORM set_config('sbrain.import', '', true);
END $$;
