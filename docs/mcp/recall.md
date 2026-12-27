# Personal preferences and contextual recall

MCP 2.30 keeps database schema 19. Inspect `get_capabilities` after refreshing
a connection. Search, preview and resume confer no additional permissions.

## Task lookup and attention

Use `resume_task` with both IDs for a known task. For a known title, start
with `list_tasks` in the project, `selection=actual_tasks`, `projection=compact`
and a literal `q`. Exact titles sort before partial titles. Equal titles
remain separate identities. Inspect the returned IDs before resuming.

For free text, `search_context` still separates canonical records and proposed
agent reports. In a saturated project term search up to eight scoped title
candidates can enter the lexical window. Exact IDs and temporal tiers retain
priority. In a neutral, unfiltered, saturated working search a phrase may
also locate one proposed task through a linked report. The lookup examines
up to 256 undated progress reports within the latest 1,024 proposed rows in
that project. `taskState.matchedProgress` points to the reported next step.
Read the effective state and current next action before acting. A match can
be older than the current report. No observation gains authority through search.

Read three separate limits. `ranking.lexicalScoringLimit` bounds local scoring
per group. `completeness.*.candidateLimitReached` signals possible unseen
matches, whose number is unknown. The card budget counts only rows removed
from the selected page in `omittedRecords` and `omittedWorking`. More bytes
can recover a clipped page. Narrow the query for a saturated window. The
first result in each requested nonempty group stays protected. Where space
permits, cards also retain an exact scoped task title in its original order.

In `list_tasks` and `get_project_dossier`, use views `current`, `deferred`
and `history`. Unresolved runs, invalid execution evidence and outstanding
reconciliation always stay current. Suppressed work in paused or retired
projects and nonterminal tasks with only deferred blockers appear in deferred,
including when the task itself is open or in progress.
Post-closure attention signals appear in history. Existing `attention` counts
keep their original definition, which excludes some postponed work. The
project's `attention.triage` and portfolio `triage` cover the entire selected
task set, including when a task page is filtered. `projectOnly` counts active
mentions without a task by category. Inspect those using `list_blockers` with
`projectOnly=true` and no task ID. Nothing is resolved by applying a filter.

## HTTP throttling

HTTP 429 includes the server delay when available. A stateless Python bridge
can wrap its single-attempt sender with `ops/mcp_transport.py` and raise
`RateLimited` with the Retry-After header on this status. It returns JSON-RPC
error -32029 with the delay and retry count. Only allowlisted local reads
can retry once for a valid wait up to two seconds. Search requires explicit
`localOnly=true`. No automatic replay applies to writes, unknown methods,
application errors, timeouts or uncertain outcomes. Check the original
receipt before retrying a write. Reconnect long-running stdio clients after
updating the adapter.

## Start a task

Pass a short current `focus` with `resume_task`, or describe the task in
`get_work_context.task`. A resume of an open, blocked or in-progress task
can use the title and current action when focus is absent. Treat
`relevantRules` as leads. Read the indicated record before applying a rule,
especially when `textOmitted` or `subjectOmitted` is true. Up to two accepted decisions or
constraints can fit after the protected state. Their absence has no meaning
about the existence of rules. The read stays local.

The matcher considers up to 128 recent supported project rules. It excludes
other tasks, paused and retired projects, invalid windows, missing evidence,
review warnings and stale records. Distinct dates can represent different
events. Repeated matches are collapsed for display only. For example, a
permanent employee reassignment and temporary shift coverage are different
requests. The RO/EN vocabulary also distinguishes backup recovery and
production deployment. Project term searches reserve up to 12 filtered
procedure candidates in these cases. Phrase, historical and identifier
searches keep their existing behavior. Other subjects use token and concept
overlap. This sample can miss old rules and ambiguous paraphrases.

## Before saving durable information

Use `check_memory` with projectId, optional taskId, subject and text. Inspect
each match's review status, revision and source. Local comparison uses shared
concepts, polarity, numbers and explicit replacement language. It considers
up to 48 additional accepted facts and 48 proposed agent records. The result
returns at most five pointers. A match can indicate a duplicate, a possible
duplicate, a possible conflict, a possible replacement or related evidence.
Only the text comparison is exact. Review findings before any correction.
No operation merges, deletes or promotes anything on the strength of a match.

With `semantic: true`, the existing OpenAI allowlist, privacy filters,
cancellation and budget govern a second opinion on bounded pairs. Only a
returned modelSuggestion indicates model comparison. A null suggestion is an
abstention. Long or withheld text stays local. A changed snapshot invalidates
the assessment. Preview can incur cost. Writes never make this network call.

Captures, record creation, owner notes and correction proposals also run the
local comparison for facts, decisions and constraints inside the original
transaction before persistence. `memoryCheck` is part of the idempotent
receipt. Replaying a receipt preserves its original observations.

## Personal preferences

Set the optional `useContext`, `replyStyle` and `replyLanguage` through
`settings.update` only at the owner's request. For example, a single-user
installation can set `{"set":{"useContext":"personal_noncommercial"}}`.
All authenticated connections to this installation share these enumerated
defaults. The value `unspecified` clears a default. Panel language remains
independent. These are preferences, never credentials, legal conclusions,
permissions or cross-project record references. Read back `settings.read`.
The defaults are visible in capabilities and in task reads when space allows.
Before reverting to a strict older reader, remove only the three optional
keys from the private preferences JSON atomically while the service is stopped.
Preserve existing panel values and restore the previous release as usual.

## Progressive tool discovery

The full catalogue remains the default. Clients able to invoke tools by
their original names may send `X-ContextKeep-Catalog: compact` to receive
14 core schemas. Find operations using `get_capabilities` with a `query`
such as `list records`. Request a specific schema with `toolName`, for
example `list_records`. The client calls that original tool directly with
its normal validation, annotations and permissions. Clients that restrict
calls to advertised names should keep the full catalogue. The header only
changes discovery. It grants no access and provides no generic execution tool.

## Related context

MCP 2.30 adds an optional `temporal.contextOnly` signal to project working
proposals. Read these rows at the end of the selected page as context.
They still count toward the page limit. Cards retain the reason. The web
view puts them under **Related context**. If all matches are contextual,
look for direct evidence or say what remains unconfirmed.

- `planned_time` means the requested times occur in a next step and are
  absent from the title, report text, summary and outcome. Verify the event
  date, local time and receipt before claiming delivery.
- `artifact_match` indicates matching words in attachment references with
  little direct support. Inspect the artifact before citing it.
- `earlier_progress` marks an update followed by two consecutive linked
  updates matching the same topic. Read the current task before acting.
- `earlier_patch` marks an older dated patch in a product series. Check
  the installed release and any reversals separately.

These are bounded textual hints. Absence of a flag gives no assurance
of accuracy or completeness. Explicit phrase searches and historical
mode retain normal retrieval. For longer neutral questions one direct
pair of distinctive terms can lift a proposal to sixth place within the
existing scoring window. No extra records are read.

## Scoped search quality

MCP 2.29 and HTTP search accept an optional `recordedThrough` UTC ISO timestamp
ending in Z, for example `2025-03-19T13:12:07.250Z`. The instant is inclusive.
It intersects `recordedFrom` and `recordedTo`, which still denote whole UTC days.
For retrospective retrieval, provide the actual time of the question.
Records written, imported or last updated later are excluded before selection
and before any provider call. The time filter also omits live task state and
project/source discovery. It cannot reconstruct earlier revisions. Event dates,
validity windows and review metadata retain their separate meanings.
The web search control uses UTC and a distinct offline cache entry.

In project working searches, longer term queries can reserve up to four
scoring slots for distinctive terms in the scoped lexical sample. Repeated
automated review reports fill spare places within the same temporal tier.
For conversational questions of six or more tokens, a link host alone is
insufficient lexical evidence in an automated review. Explicit review,
phrase and identifier lookups remain available. No history is deleted.

Working term searches also check a closed Romanian and English vocabulary
against direct titles and excerpts. For example, “raportul săptămânal” can
match “weekly report” within the existing candidates. A translated or inflected
term needs a second matching title concept or at least three distinct matches
overall. Longer questions require coverage of at least a quarter of the
selected concepts. This step keeps the first six lexical positions and can
use positions seven and eight within the current time tier. Numbered questions,
phrase searches and synthesis do not use this adjustment. It does not infer
that a proposed report is current or accepted.

A project working query with room beyond the first six results can also
find a translated operation absent from the lexical window. For example,
“exportul lunar” can retrieve “monthly export”. One scoped FTS lookup
checks up to four fact titles. Two or three dictionary concepts including
an operation must occur as whole words in the title, along with any
specific qualifiers. Only one additional observation can enter the page,
after the first six hits or at the end of a shorter list. The lookup
reuses project, task, source, authority and write filters. It skips current,
historical, numbered, identifier, phrase and synthesis queries. Existing
provider limits and privacy checks still apply.

For a current release question naming a single PR (for example
`Is PR #17 in production?`), the working bucket checks up to sixteen
additional scoped FTS hits within the same scoring cap. Direct reports can
precede generic dated matches for unrelated releases. An older result with
`temporal.newerReference` has a later comparable observation or report in
the bounded set. Observations use event or effective time. Undated reports
compare recording times only. Equally timed or incomparable evidence may
conflict. A missing warning does not prove freshness. Verify the exact
project, artifact, effective state and delivery evidence before acting.
