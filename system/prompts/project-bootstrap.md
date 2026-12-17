<!-- The owner's first message in a conversation with pl:<project>, mode explore, that `sbrain project bootstrap <project>`
opens (sbrain/src/cli/project.ts): the Lead builds its project memory from the repository and the recorded messages. An
ordinary owner turn: visible in Threads, its Write/Edit calls in knowledge/ committed with it (D-342). `<project>` is the
project's name; comments are left out. Generic on purpose: no private content (this repository is public). -->

Build your memory of <project> from what exists: its repository and what sbrain has recorded. Take the time it needs;
I will read the result.

1. The repository, in your worktree: README, CLAUDE.md, AGENTS.md and the docs they point to; the layout; how to build,
   test and deploy, and where CI runs; `git log --since=90.days` and the branches; `gh pr list` and `gh issue list`
   (open and recently closed) if gh works here.
2. The conversations: message_find {query: <name>} with the project's name, its repository's name and any other name
   it goes by, across every source (add `source` to narrow), and message_find {conversation: <name>} for conversations
   titled after it, to learn where it is discussed. Then message_find {conversation: <key>, since: <YYYY-MM-DD>} on each
   of them (next_offset pages further) for who is involved and what was decided, asked or promised in the last weeks,
   and {from: <person>} for what one person said; memory_get <message id> for a whole thread. memory_state on
   <project> for what is open and what changed.
3. Your memory folder (named in your pack), with Write and Edit only, since those are the edits that get committed:
   - `PROJECT.md`, 4 to 8 KB. It opens every conversation you have about the project, so make it dense and current:
     `# <project>` and one line on what it is; `## Now` (in flight, dated); `## Repository` (layout, stack,
     build/test/deploy commands, default branch, CI); `## Where it is discussed` (each conversation's key, title and
     source); `## People` (who, their role, their people/ file); `## Decisions` (dated, with evidence ids); `## Open`
     (questions, risks, open PRs and issues); `## Dormant`.
   - `topics/<topic>.md` for detail worth keeping that does not fit there. Its first line says what it holds: that line
     is all your pack shows of it.
   Keep what the folder already holds while it is still true. Cite event ids and `path:line`; mark assumptions.
4. Reply with a short account of what you found and what you could not find, then one
   `sbrain route set <conversation key> project:<project>` line per conversation that is mainly about this project.
