-- 0048: a new email's subject on its Writer draft (DECISIONS.md D-367; ACTIONS §9.3). Forward-only; never edit once
-- applied. Expanding: one nullable column, which the code before it never reads; serve need not stop first.
--
-- A new email (message_draft with a conversation `gmail:<label>:to:<address>…`) needs a subject, which the agent gives
-- with the brief (the Writer writes the body). It is stored on the draft so the send, whether message_send queues it
-- at once or the owner taps Send on its review card later (D-353), builds the same email. A reply's subject comes from
-- the email answered ("Re: …"), never from here: null for every other draft.
ALTER TABLE message_drafts ADD COLUMN subject text CHECK (subject IS NULL OR length(subject) BETWEEN 1 AND 998);
