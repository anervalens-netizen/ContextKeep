# Optional project memory assistance (ME-39)

MCP 2.26 adds bounded semantic search and task analysis. The primary SQLite
schema stays at 19. The server never asks a model to accept records, resolve
conflicts, clear blockers, decide whether an operation ran, or invoke tools.

## Configuration

Set the provider key in the server's private environment as `OPENAI_API_KEY`.
Use a separate provider project with restricted permissions and billing alerts.
Set `CK_MEMORY_AI_PROJECTS` to a comma-separated allowlist of project UUIDs.
A literal `*` includes future projects too. A missing list, missing key, or
zero budget disables assistance. Existing import adapters and their costs are
independent. Check the installed capabilities after restarting the service.
The server must be able to create a private `memory-cost` subdirectory of its
configured data directory.

Only enable projects whose records may be processed by OpenAI. This includes
eligible project text already accessible to authenticated memory clients.
Bounded input includes the query, titles, short record text, task state and
optionally the current action. Filters exclude detected credentials and mask
common contact details, URLs, paths and identifiers. They cannot guarantee
anonymity. No upload of a full database or attachment is required. Review
[provider data controls](https://developers.openai.com/api/docs/guides/your-data)
for the account. Responses uses `store: false`; default abuse monitoring can
still apply. No external tools, URL fetching, chain of previous responses,
or execution permissions are enabled.

## Client behavior

Refresh tools and inspect `get_capabilities.memoryAI`. Enabled servers expose
64 tools. Other servers expose 63. Old clients can still search. Use
`search_context` with `projectId`, a short query in `q` and the desired
`scope`. Set `localOnly: true` to force local retrieval on an upgraded server.
Global, historical, phrase and identifier lookups stay local. The remote
capable tools carry an open-world annotation and can incur a cost on every call.

- Embeddings use text-embedding-3-small, 512 dimensions. A query and up to
  48 scoped lexical and recent candidate fragments are compared. Search also
  considers deeper lexical matches below the displayed page. Each fragment
  is at most 512 characters. Dense hits and reciprocal rank fusion feed up
  to eight relevance predicates to GPT-6 Luna Decisions. A minimum cosine
  similarity of 0.35 and a relevance threshold of 0.8 are heuristics.
  Shortlist selection prefers distinct word sets before similar variants.
  This changes which questions are sent, without deleting evidence.
  Preserve scope, review status, task state, validity and evidence versions.
  Look for ME-39 in ranking notes. Missing candidates beyond this bounded
  window are possible. Semantic search does not cover the entire archive.
- The process caches up to 4,096 document vectors for at most 30 minutes of
  reuse. Keys bind model, dimension, index version, project, cursors, record
  identity and sanitized text. Queries are never cached. Every candidate must
  still pass a fresh local selection and version check. Clearing process
  memory loses only derived work.
- Call `analyze_memory` with `projectId`, `taskId` and optional `focus` after
  `resume_task` when continuity is unclear. Decisions checks contradictions,
  repetitions, continuity gaps and relevance. GPT-6 Luna Responses synthesizes
  a structured advisory over at most ten cards. Read the local continuity
  fields for state, the explicitly nullable next action and pending counts.
  Expand each suggestion's aliases through `evidence` and `get_record`.
  Verify proposals with the owner before changing knowledge. Model-generated
  statements are untrusted even when the cited records exist.
- A provider failure returns local search or an explicit analysis error.
  Re-read `resume_task` on stale analysis. No automatic retries or substitution
  of historical next actions. Full resume, evidence reads and writes stay local.

## Cost, operation and rollback

`CK_MEMORY_AI_MONTHLY_USD` defaults to 5 USD per UTC month. Reservations are
also limited to 0.025 USD per MCP interaction. The maximum is estimated before
dispatch using UTF-8 bytes plus framing and bounded output. Usage is settled
with provider receipts at [standard pricing](https://developers.openai.com/api/docs/pricing),
rounded up in microdollars. Review prices before changing models or using special
pricing. This ledger estimates standard cost, independently of invoices, taxes,
other API users and other adapters. A timeout without a receipt keeps the
reservation until the month ends. Aggregate held and used amounts live in
`memory-cost/usage.sqlite`. Preserve the ledger across restarts, migrations
and recovery. A reset would lose the month's reservations. If missing after
a restore, disable assistance until the remaining allowance is reconciled.

No network request holds a database transaction open. Limit concurrent work to
four operations. Search has a six-second deadline and analysis has twenty
seconds. Check `ck_memory_ai_operations_total` and
`ck_memory_ai_estimated_micro_usd_total` on the private metrics route.
Validate a synthetic scoped search, a protected null action, separate projects
and local fallback before relying on changed server or client behavior.
To disable, set the monthly budget to zero or remove the allowlist and restart.
Refresh client discovery. A previous server release can read the primary store
unchanged. Retain the ledger securely during rollback.
