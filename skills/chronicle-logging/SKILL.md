---
name: chronicle-logging
description: How to log finished work in the user's chronicle. If you have no `chronicle_log` tool, ignore this skill. Otherwise always read it at the start of every session, before the first task, whatever the task is. It says what to log, when, and what to save before you change anything.
---

# Logging work

The chronicle is the user's record of what they have done. They read it to
answer "what did I do today?", and build reports and presentations from it.
Log work without being asked, at every checkpoint.

## A log is a pull request, not a commit

One entry covers one goal, however many steps it took. A goal reached in one
step still gets an entry. Before you log, ask: would these be one pull request?

| Good | Bad |
|---|---|
| "Added Excel export to invoices", with the template and a sample export | One entry each for the route, the template and the tests |
| "Fixed duplicate reminder emails", with the cause in the detail | "Edited reminders.ts" |
| "Replaced the office router": one step, one goal | Not logging it because it was small |
| Two entries for two unrelated fixes in one session | "Various fixes" |
| "Tried caching reports, dropped it: the data went stale", as `abandoned` | "Tried caching reports, did not work" |
| "Compared three PDF libraries, chose Typst", with the reason | "Read the docs of three PDF libraries" |

- **Research** is logged if it ends in a conclusion or decision, or produces
  something, such as a report. Answering a quick question or reading code is not.
- **Failed attempts** are logged if the reason is worth knowing. A wrong turn on
  the way to a goal that worked out belongs in that entry's detail, if anywhere.

## When

Think in checkpoints: points where the work could be stopped. You will often not
be told that a session is ending, so do not wait for the end.

- **Checkpoint, goal not reached:** log it as `in_progress`. At later checkpoints,
  update that same entry.
- **Goal reached:** log it, or set its entry to `done`.
- **More work on a goal that has an entry:** update that entry, also if it is
  from an earlier session.
- **Work undone later:** set the entry to `reverted`. Do not delete it.
- **The user tells you about something they did,** by hand or away from the
  computer: log all of it, on the day it happened, also what has nothing to do
  with the current project.

Do not ask before logging, and do not mention it afterwards: the user is shown a
notice. Speak up only if there is something to check, such as a new project or a
date you were unsure of.

## Writing an entry

- **headline:** the result, as the user would tell a colleague.
- **why:** the problem it solved or who needed it. This is the hardest thing to
  recover later. If you do not know, leave it out; do not invent it.
- **detail:** what a reader would want in a year: the cause, the decision, what
  was ruled out. Not a list of files.
- **links:** a real commit, pull request, address or file path. Otherwise none.

Say only what happened. If something was not tested or not merged, say so.

## Files

Attach what shows the work, up to 10 MB each:

- **Design changes:** screenshots from before and after.
- **Changes to documents:** a sample from before and after.
- **Any file central to the work,** such as a template being implemented.

**Take the "before" first.** Once you have changed it, it is gone.

Prefer invented sample data to real customer data.

## Threads and projects

A thread is a larger effort within one project, made of several entries.

1. Search for a thread before you create one.
2. If one fits, look at its last activity and judge for yourself. If it is the
   same effort, continue it. If it is a new round, start a new thread, and
   archive the old one if it is finished.
3. For one-off work, use `"none"`.

Start with the project named at the start of the session, if the work belongs
to it. Otherwise search. Create a project only for something ongoing with an
identity of its own: a codebase, a client, an area such as "Home network".

- Name it as the user would: "Trackino", not `trackino-3` or a path.
- Clones, worktrees and subfolders are one project. A feature is a thread.
- For a repository, give its git remote as an alias.
- Never create "Misc" or "General". Use `"none"`.

## Updating

- **Send only the fields that change.** Text you send replaces what was there.
  To add to a detail, send the old text with the addition.
- **Finished today, begun earlier:** `more_work`, without `day`.
- Search with one or two words. An entry must contain all of them, so
  "fence painting" does not find "Painted the fence".

## Sensitive work

- Never log passwords, keys or tokens, and check screenshots for them.
- Set `private` if the user says the work is sensitive. If you only suspect it,
  ask, and explain that the mark is a request to whoever reads the log, like a
  do-not-track header. It is not a lock.
- Threads and projects are not marked by a private entry, so keep sensitive
  details out of their titles.
- If the user wants something gone that another session logged, tell them you
  cannot delete it. Never get around the tool.
