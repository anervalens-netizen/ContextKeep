# Pure ContextKeep differential adapter

This adapter reuses the unchanged shared comparator from
`anervalens-netizen/astancu-website` commit
`b72a41e148992bd831b49b2fe2305e8c29df4dcd`.
The vendor manifest binds the exact upstream blobs and SHA-256 values.
It adds domain execution and a synthetic corpus. It does not replace the
existing evaluation harness or change application behavior.

## Covered contract

The 30 cases exercise deterministic mandatory/relevant row selection,
section omission accounting, compact record/checkpoint recovery, and work-context
packing at bounded and unbounded budgets. Independent expectations preserve
accepted versus proposed provenance, explicit cleared actions, closed task state,
visible truncation and Unicode character accounting. Tests calculate packing
and provenance checks against the original input outside the implementation VM.

The selected source closure is exactly five files: `context-selection.ts`,
`context-packing.ts`, `context-budget.ts`, `evidence-read-defaults.ts`, and
`lib/errors.ts`. All are copied into a temporary read snapshot and hashed.
Changed, missing, linked or oversized source input prevents a pass.

This is a pure selection/presentation slice of ME-10/ME-11/ME-12 and ME-47.
It does not measure SQL/FTS ranking, source recall, protected-task database
assembly, live permissions, provider billing or usefulness to an autonomous
agent. Existing programme status and the frozen held-out evaluation are unchanged.

## Run

Require Python 3.12 or later and Node 24. No npm installation or database is
needed for this adapter.

```sh
python3 -I -B -m unittest discover -s scripts/differential -p 'test_*.py' -v
python3 scripts/differential/run.py --baseline /path/to/baseline \
  --candidate /path/to/candidate --output /path/to/private-report.json
```

Exit 0 means parity and both independent invariant sets pass. Exit 1 means a
behavior difference or invariant failure. Exit 2 means execution, input or
verification is incomplete. An unexpected exception, non-JSON value, timeout,
denied import, missing/duplicate output case or invalid corpus is an error.

Reports contain fingerprints, source/corpus/controller hashes and Node version,
not input/output payloads. The output writer is atomic and creates mode 0600
files. Error reports use only the local standard-library writer, so a refused
manifest or runner replaces an older success report without loading that runner.
Preserve reports privately when they contain operational source identity.

## Execution boundary

The shared process runner removes caller secrets and loader overrides and caps
time and output bytes. The Python shim replaces itself with Node so timeout
ownership remains with the same process. Node loads only the declared source
closure into a fresh VM realm with explicit import links and disabled string/Wasm
code generation. Input objects are reconstructed inside the realm. No database,
filesystem or network API is exposed to source functions.

These are best-effort effect guards, **not an OS security sandbox for hostile
code**. Run only reviewed source on a suitably isolated executor. No application
initializer or package installation is invoked.

The adapter preserves JSON serialization semantics: undefined object properties
are omitted; undefined results, undefined array entries, non-finite numbers,
cycles and non-JSON objects fail. Type, ordering, missing-versus-null and
provenance remain visible to the shared comparison.

## Trusted CI controller

The hosted workflow separately runs candidate adapter regressions, then
extracts the comparator, adapter and corpus from the exact base commit.
`ci.py` checks those bytes and reads only the five implementation blobs from
each exact Git commit. Candidate changes cannot substitute their own comparator
or remove baseline invariants.

Introduction is an explicit exception only for base
`5ee5b88c15b6fda60793448272f4f3c850605070`, which predates this adapter.
That report says `candidate_bootstrap`; the workflow extracts the controller
from the exact candidate Git commit, never from the mutable worktree after tests.
Every control file and the corpus must match that candidate's blobs. A partial
baseline controller fails even at the introduction base. Every later missing
base controller fails. The report records both Git commits, implementation blob
identities, and the control commit and blobs. Error reports use only the CI entry
point and the standard library, so a rejected controller cannot execute through
the report writer.
Intentional behavior changes require an independently reviewed contract update;
there is no automatic difference acceptance.

## Authority and interrupted execution

The fixture corpus protects provenance and explicit omission presentation.
Actual execution authority and no-replay behavior stay in the existing server
tests: `workflow.test.ts`, `improvement-l3-capture-work.test.ts`, and the
provider adapter tests. A completed process is not a verified task; an expired
start lease does not authorize replay. This harness introduces no new store,
scheduler, provider framework, subagent role system or compaction hook.

Adapter regressions include equal-but-wrong baseline/candidate,
provenance changes checked against original inputs, non-finite/undefined output,
forbidden imports, timeouts, forged candidate verification and immutable Git
controller checks, bootstrap corpus/control tampering, partial baseline bundles,
and local implementation edits ignored by exact-blob extraction. These synthetic tests are a bounded correctness gate, not
a claim that all continuity mechanisms are newly implemented or fully qualified.
