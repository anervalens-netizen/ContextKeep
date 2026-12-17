# HTTP and MCP recovery contracts

## HTTP mutations

For a supported authenticated mutation, the `Idempotency-Key` identifies one
logical event and the request hash binds its method, URL and canonical body.
The server persists the business effect and the completed response before
emitting response bytes. A completed claim can be replayed byte-for-byte;
`pending` is retryable only as an in-progress 409; `indeterminate` means the
effect may have committed and must be reconciled.

Completed response bodies older than the configured retention window
(default 30 days) are compacted into durable key/hash tombstones. A retry returns HTTP 409
with `idempotency_result_expired`: the earlier request completed, but its
stored response expired. A completed request may have been a validation/error
or other non-mutating result; this code does not claim that a mutation was
applied. The protocol meaning is completed request, expired stored result, and
`reconcile` next action. The client reconciles, and the server never auto-rekeys
or executes the mutation again. Indeterminate outcomes remain durable and use
`idempotency_outcome_unknown`. Both responses are implemented recovery states;
clients must distinguish unknown effect from expired completed result.

## Cursor and reset recovery

Canonical and working cursors are scoped separately and carry the project
revision used to build their snapshot. An expired page token is discarded.
The client restarts from committed cursors or requests a full snapshot when
the server says `resetRequired`; it does not apply a delta to a different
revision or fabricate a stable event identity.

## MCP results

MCP responses retain both protocol forms: a text content item and
`structuredContent`. The result-byte ceiling covers the complete serialized
dual-form result (currently enforced by the server safety boundary), while a
semantic context budget controls how much useful project context is selected.
Those budgets are distinct: shrinking semantic context is not a way to evade
the protocol-byte limit, and byte truncation must not produce an invalid
structured result. Credential-like values are rejected or redacted at the
boundary.

Server MCP also maps an older oversized or corrupt cached reply to
`idempotency_result_unavailable`, retains the original key and directs
reconciliation. It does not create a new key or re-execute the write. This
implemented path is separate from `idempotency_outcome_unknown` (unknown
effect), `idempotency_result_expired` (compacted response) and `result_too_large`
(a newly generated result exceeding the result budget).
Clients should inspect the structured error code and `nextAction`, preserve
the original idempotency key for an explicit retryable in-progress case, and
reconcile state before retrying any indeterminate or expired result. See the
[MCP safety implementation](../apps/server/src/mcp/safety.ts) and
[context delta service](../apps/server/src/services/context-delta.ts) for the
current source behavior.

## Browser storage refusal

Cosmetic settings can use a memory fallback. Unreadable privacy settings are
not reported as cleared data. The owner may explicitly open an online-only
view without reloading; local persistence and replay remain disabled. Private
reads do not resume before that choice. Queued operations never move silently
to volatile storage or receive replacement event keys.

## Maintenance writers

Migration, seed and non-dry-run portable import share the server runtime lease.
Stop the application before invoking these writers. Online backup readers and
portable-import dry-run validation remain supported.

## Workflow and evidence recovery

Webhook renewal is generation-fenced: a permanent error from the old generation
cannot invalidate the new subscription. A stale failed delivery retries with the
same event identity and current credentials. Real permanent errors still stop
retrying; unsubscribe still revokes pending deliveries.

The event pump drains before the SQLite ownership boundary. An unfinished
transport is cancelled after the bounded shutdown grace period and leaves a
recoverable pending row; its late completion cannot modify the closed store.
Recovery reuses the retained event identity rather than starting another executor.

Schema-19 verification receipts preserve historical decisions and identify
changed, retracted or legacy-unbound support. See
[Execution evidence](VERIFICATION_EVIDENCE.md) before closing work or finishing
an event continuation after recovery. Do not fabricate bindings for old records.

The authenticated `/api/health` endpoint performs a live database read. It is a
minimal application-readiness check, not a backup, restore or host-delivery test.

Schema-19 backup verification requires both execution-evidence tables, their
required columns (including the captured proof fingerprint), and the associated
lookup indexes. SQLite integrity alone cannot certify a copy missing these
objects. Historical schema copies remain validated against their own version.

## Incomplete provider extraction

The OpenAI extraction adapter refuses an explicitly unfinished or failed
Responses envelope even if its output text is already valid JSON. A present
response or output-item status must be `completed`; non-null `error` or
`incomplete_details` also prevents extraction. The failure is HTTP 409 with
`openai_incomplete_output` and a generic message that excludes provider error
text, output contents and response identifiers. It produces no candidates and
adds no automatic retry.

Malformed envelopes, non-JSON responses, output containers or content items
return HTTP 409 with `openai_malformed_output`, also without provider text or
identifiers. Initial imports and existing-source extractions keep a failed job
per refused response and a `provider_call.response_refused` audit event linked
by job ID. Validated actual usage is stored separately from the preflight
estimate. Missing or invalid counters remain unknown. The extraction status
reflects the latest attempt, while an explicit retry preserves the failed
job's evidence. A refusal adds no source, excerpt, candidate or evidence link.

Legacy compatible envelopes that omit status metadata retain their existing
behavior. Completed output still follows excerpt-identity validation and the
existing `owner_declaration` to `agent_report` clamp. Valid JSON, process
completion, proposal creation and accepted knowledge remain separate evidence.
This guard changes no provider selection, model, schema or authority policy.

See the official [Responses status contract](https://developers.openai.com/api/reference/resources/responses/methods/retrieve)
and the synthetic `openai-completion.test.ts` and `openai-refusal-http.test.ts` suites.
