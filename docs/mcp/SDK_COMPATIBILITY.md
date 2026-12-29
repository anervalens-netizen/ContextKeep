# SDK compatibility

MCP interface version: 2.30.0. Supported protocol contract: 2026-07-28.

See [personal preferences and contextual recall](recall.md) for rule suggestions, memory checks and compact tool discovery. The full catalogue has 64 local tools and 65 with OpenAI enabled.

Use authenticated MCP requests against an operator-configured endpoint. Resolve a project, read bounded work context, preserve canonical versus proposed provenance, then capture progress with a stable idempotency key. Never put private project records into the public repository or CI logs.
Runtime dependency: @modelcontextprotocol/server@2.4.0. Verify the dependency version in apps/server/package.json when upgrading.

## Optional OpenAI assistance in 2.26

MCP 2.26.0 exposes 63 tools by default (61 model-visible and two app-only selectors).
Enabling [project memory assistance](openai-memory.md) adds one model-visible
read, `analyze_memory`. Discover the current catalogue and open-world annotations.
The `search_context` input adds optional `localOnly`. Local resume is unchanged.

## Additive source discovery in 2.24

The additive read-only `search_source_evidence` tool uses the existing
project authorization and leaves schema version 19 and installed widget
resources intact. Refresh the host's tool list to discover the new tool.

## Additive search state in 2.22

`taskState` is optional on current actual-task search records in HTTP and MCP,
including compact results and the legacy canonical alias. Clients that ignore
unknown fields remain compatible. `taskStatus` retains the original record
value. Clients displaying effective state must also preserve the winning source's
review status and evidence basis; accepted task authority does not accept a
proposed progress report. This change does not alter schema version 19, the
protocol version, tool count or the installed panel resource.

## Panel v7.5 contract

MCP 2.20 exposes 62 tools (60 model-visible and two app-only selectors), including native `settings.read` and
`settings.update`. Preferences live in a separate atomic JSON file in the
configured data directory. Partial updates preserve omitted fields; they do
not create memory records or execution receipts. Unlike memory mutations,
`settings.update` accepts the native `{set: {...}}` contract without an
idempotency key. Its returned values are read back after persistence.

The low-level SDK2 server advertises the settings extension in both protocol
routes; it does not use the SDK1 registration helper. The fallback panel editor
uses the same tools and offers explicit preference readback. It is not evidence
that a host implements native settings.

The opener points to `ui://contextkeep/tasks/v7.5.html` and includes a bounded,
timestamped first-screen projection. Matching fresh reads consume that
projection once. Missing or expired preferences are read before data loading.
Task selection belongs to each panel; saving preferences does not select a
task in another conversation. The v7.4 resource URI remains readable.

In “What matters now”, an optional single-line title followed by at least
two steps renders as a read-only list with a completion count. Start each
step with `✓ ` (completed), `◐ ` (in progress), `○ ` (to do), or `! ` (blocked).
Markdown `- [x] ` and `- [ ] ` also work. Mixed prose and incomplete summaries
keep their original line breaks without a count. Rendering preserves the
reported text, review status and task state.

Task navigation filters run before pagination and use the dossier's effective
state and attention rules. Project-wide attention stays visible when a search
narrows the main task cards. Attachment and active-chat messaging are explicit
actions, with independent acknowledgement and no automatic replay of an
uncertain message. Message acceptance is not execution confirmation.

## Release rollback

Historical widget URIs, including v6, are compatibility aliases to the selected
release's widget. They are **not** immutable bundles or rollback controls.
Rollback must select the previous complete application release through the
supported deployment path, restart the sole primary process and verify its
actual database path/inode and runtime identity. Preserve the preferences file
and production database; v7 introduces no database schema migration.

Contract, synthetic browser and locale tests qualify development behavior.
Native ChatGPT, Codex and Android acceptance, supported rollback and production
identity require separate live evidence before release closure.

The v7.1 resource revision fixes responsive search controls and keeps v7 as a compatibility alias. After updating an existing developer connection, use its supported **Refresh tools** action so the host discovers the current resource and native settings. Reload the existing panel and verify its controls; a server version alone does not prove a refreshed host bundle.

The v7.3 resource uses one depth-aware server resume projection, explicit field provenance, independent history pagination, and structured errors. Compatibility reads retain v7.2 and earlier installed resources.
