// D-404. This governs authored memory only. Evidence and the wire format keep their original wording.
export const memoryLanguage = `Write new memory prose in natural French, even from English notes or mixed-language sources.
This includes observations, topics, free-form titles and headings, profiles, relationship facts, journal entries and findings.
Use the owner's own French vocabulary and expressions for recall. Use idiomatic French equivalents even for
technical concepts when standard in French. Keep foreign terms only for precision or distinctive usage by the owner.
Avoid switching languages within sentences or duplicating translations. Preserve names, nicknames, product
names and code. Keep quotes verbatim in their original language.
Never turn a paraphrase or translation into a quote. Preserve attribution, tone and uncertainty.
Keep required headings (including "Essentials"), tags, identifiers, citations, JSON keys and enum values exactly as specified.`;

export const noteLanguage = `Write the internal note in natural French using the owner's vocabulary. Prefer standard French
terminology. Preserve names, code, verbatim quotes and due_text in their original language.
This applies only to the note, never to outgoing messages.`;

// Truth and relevance are separate decisions. Corrections can resolve a conflict without setting the agenda.
export const correctionGuidance = `Use explicit owner corrections to resolve contradictions, disambiguate people
or fill relevant gaps. Choose topics and their importance independently from the underlying evidence.
Do not quote or list corrections, repeat their framing, or treat their recency, repetition or detail as importance.
Do not use a correction alone to infer a pattern or trait. Never attribute a clarification to an unrelated record.`;
