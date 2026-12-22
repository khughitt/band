# Attempt record

Type: data model; document types 1. This covers what band keeps for one attempt: its
directory, the `events.jsonl` log with every event type band appends and each field,
the states and end reasons derived from it (with `band run`'s exit codes), the artifact
manifest, the provider configuration and local endpoint snapshots that events carry, and
what a named review route and the review cards record.
The event log is currently unversioned: no event carries a schema version. The artifact
manifest accepts `schema` 1 only. [Attempts](attempts.md)
describes the protocol that writes these events. Two other kinds of attempt keep their own
stores and events: [offline development](development.md#offline-development-attempts) and
[attended artifact review](artifact-review.md#attended-artifact-review-attempts). The
admission journal is described only as far as an attempt refers to it.
[Policy and grants](policy.md) describes the recorded grant;
[resolution records](resolution-records.md#decision-schema) the decision schema; [review](review.md) the
reviewer's findings; [local models](local-models.md) the qualification behind a local
snapshot. Fields marked *diagnostic* explain a run but no band reader decides on them.

## Directory

An attempt lives in `$XDG_STATE_HOME/band/attempts/<id>/` (`$HOME/.local/state/…` when
unset); `<id>` is a ULID, its last eight characters in lower case the short id.

| Entry | Content |
| --- | --- |
| `events.jsonl` | the event log (below) |
| `admission-evidence.jsonl` | the observations that released the attempt's reservation, appended when it settles ([admission and claim events](#admission-and-claim-events)) |
| `lock` | the attempt lock (`flock`), held by the runner or by recovery |
| `attempt-report.md` | the report for the person, rewritten by band and appended to by recovery |
| `artifact-<uuid>.json` | one artifact manifest per capture |
| `logs/` | `setup.log`, `baseline.log`, `checks-<n>.log` |
| `sessions/worker`, `sessions/review` | pi's session files |
| `worker-context.json` | the sealed Lore selection behind the worker's `AGENTS.md`, with the declared worker and the delivered file's digest; band writes it before starting pi for a change kind that asks for `global` ([`worker-context`](#session-events)) |
| `agent/`, `review-agent/` | per-session pi agent directories (`models.json`, `auth.json`, the worker's `AGENTS.md`) |
| `review-reply.md` | the reviewer's raw reply (`review-reply-1.md`, `review-reply-2.md` and `review-packet-1.md`, `review-packet-2.md` on `document-revision/1`) |
| `review-request.md`, `review-snapshot.json`, `review-data/` | on a named review route, the sealed review packet, the index of the captured tree and its blobs under `files/`; band writes them while preparing the review ([named review routes](#named-review-routes)) |
| `review-home/` | the private `HOME` of the session on an explicit Pi review route |
| `input.json`, `proposal.json`, `proposal.md`, `worker-reply.md` | a single-pass document kind's sealed frozen input, sealed proposal, its rendering and the worker's raw reply ([proposals](proposals.md)); a `document-revision/1` attempt keeps one `input.json` and round-indexed `proposal-<n>.json`, `proposal-<n>.md` and `worker-reply-<n>.md` (`n` in `1`, `2`) |
| `work/`, `review-work/` | a document kind's empty session directories (`work-<n>/`, `review-work-<n>/`, `agent-<n>/`, `review-agent-<n>/`, `sessions/worker-<n>`, `sessions/review-<n>` on `document-revision/1`) |
| `shim/`, `gh-empty/` | the read-only `tasks` shim and the empty `GH_CONFIG_DIR` |
| `question-<question-id>.json` | on `document-revision/1`, the question message band hands to `relay inbox ask` |
| `question-state.json` | on `document-revision/1`, the `band.question` pending/settled state for round 1's optional clarification |

## Event log

One JSON object per line, appended and fsynced one line at a time. Every event has
`type` (string) and `at` (ISO 8601 UTC time of the append); no other field may use those
names. Readers reject a log in which a complete line is not such an object. A last line
without its newline is a torn tail: readers drop it, appends refuse, and the lock holder
removes it and logs `torn-tail-dropped`. Recovery treats an attempt whose log has events
but no `ended` as unfinished.

## States

State is derived, never stored whole: `state` events give `preparing`, `working`,
`verifying`, `reviewing` and `reporting` in that order, skipping what a path does not
reach; `recovery-started` makes it `recovering` and `ended` makes it `ended`.

## End reasons

`ended.reason` takes these values; `band run`'s exit code follows it. `band resume` and
`band cancel` write the same reasons but have
[their own exits](attempts.md#resume-and-cancel-exits).

| `reason` | Meaning | Exit |
| --- | --- | --- |
| `completed` | the worker settled, or `band resume` closed a clarification without an answer it could use; the verdict is separate | 0 |
| `limit` | the worker stopped at a ceiling, its usage could not be read, or a `document-revision/1` attempt could not go on to its next step: a prompt that does not fit, a passed deadline, a refused launch, unreadable round evidence, or a clarification it could not ask | 0 |
| `runtime-failed` | pi errored or its scope failed, including a session stopped before its prompt (a model, pricing or local endpoint mismatch) | 0 |
| `cancelled` | the person cancelled | 130 |
| `refused-at-start` | a check refused before the claim, or the claim was refused | 2 |
| `workspace-failed` | the worktree, tree checks, setup or baseline failed | 3 |
| `interrupted` | recovery finished an unfinished attempt; `band run`'s own check of its claim failed and it reconciled the task at once; or `band resume` or `band cancel` closed a clarification and found that the attempt no longer holds the task, which it leaves untouched | 2 when `band run` ends it; none when recovery does |
| `report-failed` | recovery finished an attempt whose source write had failed | none |
| `external-registered` | `band resolve record` registered an external fix | none |

`band run` also reports, never as an `ended` event, `waiting` with exit 0 when a
`document-revision/1` round-1 clarification parks on the user for `band resume`, `held` with exit 7 when a
[quiet-host hold](attempts.md#quiet-host-holds) withholds the launch (no attempt exists), `unfinished` with exit 4 (a write
to the task failed), 5 (stopping units failed after the park) or 1 (an unexpected
error, a clarification it could not finish publishing, or failed recovery of the task's earlier attempts), and `retry-consumed` with
exit 2; usage errors, a missing policy and `item-locked` exit 2.

## Shared values

| Value | Fields |
| --- | --- |
| exit | `code` (number or null), `signal` (name or null), `timedOut`, `stopped` (booleans); optional `error`, `stopError` (stopping the unit failed), `leftover` (processes that could not be ended) |
| issue | `check` (name), `detail`, `attempt` (id or null) |
| reference | `attempt`, `id` (decision id), `digest` (decision SHA-256) |
| reservation | `namespace`, `attempt`, `sequence` (of the journal entry that admitted it) |
| source basis | `record` (path of the task's record file), `digest` (SHA-256 of its bytes) |
| launch | on `document-revision/1`: `reservation`, `unit` (the session's scope unit) |
| review packet | on a named review route: `tree`, `snapshotDigest`, `packetDigest`, `rubricDigest`, `profileDigest` (or null) |
| review route | `name`, `digest` (of its policy entry), `harness`, `model`, `funding`, `recipeSha256`, `qualificationSha256` |
| review funding | `mode`, `controlKind` and `controlRef` (null on a metered route), `validUntil`, `allowance` |
| runner | `pid`, `startTicks` (from `/proc`), `bootId`, `host` |
| Git subject | `kind: "git"`, `attempt`, `repository` (project prefix), `startCommit`, `reviewBase`, `head`, `tree`, `patchDigest`, `dirtyDigest` (null when clean), `manifestDigest` |
| no-artifact subject | `kind: "no-artifact"`, `attempt`, `terminalDigest` (SHA-256 of the log through its first `ended`), `reason` |
| document subject | `kind: "document"`, `attempt`, `format` (`<name>/<version>`, `curation-proposal/1` today), `inputDigest` (SHA-256 of `input.json`), `digest` (SHA-256 of `proposal.json`) |
| change snapshot | `hasChange`, `diffStat`, `paths`, `head`, `tree`, `uncommittedDigest` (null when clean), `touchesTasks` (a path under `tasks/`), `digest` (of the whole change against the review base) |
| usage | `tokens` (cumulative total), `usd` (cumulative, null when unpriced) |

## Admission and claim events

| Event | Fields |
| --- | --- |
| `created` | `item` (`source: "tasks"`, `ref` task id, `version` `{updated, blob}`: the task's update time and file blob), `project`, `root` (main checkout), `kind`, `request` (`kind` the parsed kind, `overrides` `{model, base, review, reviewRoute, budget}` as given, `id` request id or null, `idReason` when null), `policyDigest`, `admission` (`namespace` or null, `sourceBasis`, `kindDigest`, `grantDigest`, null when the grant was refused), `noteCursor` (`count`, `digest` of the task's notes), `runner`. A retry adds `retry` (`predecessor` id, `grant` reference), `fix`, `fixes` (`attempt`, `revision`), `startCommit`, `reviewBase`. An external registration has `origin: "external"`, `registration` (`operationId`, `inputDigest`, `intent`, `localIntent`), `request` with only `id` and `idReason`, and no `kind`, `version`, `admission` or `policyDigest` |
| `state` | `state`: one of the five stored states |
| `reserved` | `reservation`; on `document-revision/1` also `procedure`, `deadlineMs` (the attempt's deadline, epoch milliseconds), `questionRoute` (or null) and the full `grant` ([policy](policy.md#what-an-attempt-records)). The journal entry it names binds the source basis, request, retry and the policy, kind and grant digests, and survives a lost local acknowledgement |
| `preflight-intent` | `reservation`, logged before the probes start |
| `control-intent`, `control-ended` | `id` (one invocation), `operation` (`review-effort` for the reviewer-effort helper, `route-probe` for a named review route). An intent without its end holds execution even after the units are swept |
| `claim-publication` | the fields of its fenced `claiming`, plus `result`: `outcome` `committed` (with `commit`), `refused` (with `detail`) or `unknown` |
| `source-write-intent` | `ordinal` (counts this attempt's source writes from 1), `ref`, `kind` (`note` with `text`, or `park` with `next` and `reason`), logged before the write, an assignment note forwarded by the reviewer-effort helper included. The `reported` with the same `ordinal` records completion |
| `cancel-requested`, `cancel-unconfirmed` | `reservation` whose cancellation a signal asked for; `detail` when its journal entry could not be confirmed |
| `retry-admission` | `ok`; `grant` (selected reference or null) when true, `issues` when false |
| `preflight` | `ok`. Refused: `check`, `detail`, and once known `grant`, `piVersion`, `local`. Passed: `grant` ([policy](policy.md#what-an-attempt-records)), `piVersion`, `facts` (each `fact`, `harness`, `type`, `status`, `value`, `version`), `probe: "ok"`, `policyDigest`, `limits` (each `limit`, `mark`, `reason`), `local`. A named review route adds `requestedReviewRoute` (the alias), `reviewRoute` (null when the grant was refused) and `reviewFunding` (null until the route is verified) |
| `eligibility` | `ok`; `path: "ready"` and `base` (resolved `--base` commit or null) when true, `check` and `detail` when false |
| `input` | a document kind's frozen input: `digest` (SHA-256 of `input.json`), `bytes`, `targets`, `context`, `revisions` (record id → revision) |
| `admission-freshness` | `proof`: `before` and `after` default-branch commits, `commits` (each `id`, `paths`) between them |
| `claiming`, `claimed`, `claim-refused` | `ref` task id; a fenced `claiming` adds `fence` (1), `session`, `writer` (SHA-256 of the `tasks` executable), `basis` (source basis), `stateDigest` (of the task's claim state) and `reservation`; `claimed` adds `session` (`band:<id>`), `claim-refused` adds `detail` (the tracker's message) |
| `admission-recovered` | `case` (recovery case 1–4), `writes` (`note`, `park` written) |

The namespace journal lives in `admission/journal.jsonl` beside `attempts/`.
Each transition binds a previous checksum and sequence. A `settle` entry
names its generation and references `admission-evidence.jsonl` in that attempt.
The observation records the execution-log prefix length and digest, scope
sweep, source disposition and the resolution contribution used for release.

## Workspace and scope events

| Event | Fields |
| --- | --- |
| `workspace-intent` | `path`, `name` (`band-<short>`), `branch`, `startCommit`, `reviewBase`, logged before creation |
| `workspace-result` | `ok`; `workspace` when true; `submitted` records whether Git worktree creation was submitted. Also records `detail` and `inventory` (`pathExists`, `branchExists`, `created`, `locked`; null when unknown) when false |
| `workspace` | `path`, `name`, `branch`, `branchPoint` (start commit), `reviewBase`, `defaultBranch` |
| `baseline` | `ok`. When false, `step` is `worktree` or `setup discovery` (with `detail`), `tree-eligibility` (with `check`, `detail`), or `setup` or `baseline` (with `logPath`, `exit`) |
| `scope` | `unit` (`band-<id>-<role>-<n>`), `role` (`probe`, `setup`, `baseline`, `worker`, `checks`, `review`), `argv`, `cwd`, `timeoutMs` (or null); logged before the unit starts |
| `scope-ended` | `unit`, `exit` |

## Session events

| Event | Fields |
| --- | --- |
| `user-files` | `phase` (`before`, `after`), `digests`: watched path → SHA-256 of its bytes (a directory: of its contents), or null when absent |
| `worker-context` | `path` (`worker-context.json`), `sha256` of the sealed record. Its `declaration` describes the real worker and its `delivery` gives the relative instruction path, SHA-256 and length of the read-back bytes. Historical attempts without this event have unknown selection. |
| `worker-context-failed` | `phase` and `detail` when the worker profile, selection or publication failed before either actor started. |
| `runtime-started` | `runtime: "pi-cli-rpc"`, `piVersion`, `model` (pi's selection), `thinkingLevel`, `sessionId`, `sessionFile`, `usdEnforced` (true: dollar stop armed; false: metered only; null: pricing unreadable), `contextFiles` (each `path`, `digest`, `source`), `providerConfig`; `document-revision/1` adds `round`, `participant`, `roleDigest` (SHA-256 of its role instructions), `requestedModel` and `launch` |
| `usage` | a usage value after a turn; `document-revision/1` adds `round` |
| `runtime-text-delta` | one per streamed text delta (*diagnostic*); no fields, except `round` on `document-revision/1` |
| `runtime-ended` | `stop` ([session stops](attempts.md#worker-session)), `detail`, `usage`, `usageComplete` (true: final totals; false: lower bound; null: never prompted), `assistantStopReason`, `overshoot` (`tokens`, `usd` past a ceiling, or null), `exit`, `local` (`before`, `after`), `commits` (`<sha> <subject>` lines since the start commit) and `status` (`git status --porcelain`) on a change kind, `providerConfig` (`after`, `changes`); `document-revision/1` adds the same five fields as `runtime-started`; `assistantUpdates` and `summary` (the worker's final text) are *diagnostic* |
| `runtime-context` | `sessionFile`, `status` (`recorded`, `no-system-message`, `unavailable`), `files` (each `path`, `digest`, `source: "session"`), `detail` when not recorded; `document-revision/1` adds `round` and `participant` |
| `review-started` | `model`, `usdEnforced`, `thinkingLevel`, `sessionId`, `sessionFile`, `providerConfig`; a default change review adds `rubric` (`{ path, sha256 }`); a document review adds `subject` and `packet` (below). A [named route](#named-review-routes) and a [card](#offline-review-fixture-evidence) write other fields |

## Evidence events

| Event | Fields |
| --- | --- |
| `artifact` | `subject` (Git subject), `manifestPath`, `retainedRefs`; for a single-pass document kind, `subject` (document subject), `path: "proposal.json"`, `inputPath: "input.json"`; for `document-revision/1`, `round` (`1` or `2`), `subject`, `path: "proposal-<round>.json"`, `mdPath: "proposal-<round>.md"`, `inputPath: "input.json"`, and on round 2 `previousDigest` and `previousReviewDigest` |
| `validation` | a document kind's check of the worker's reply: `ok`, `problems` (each `record`, `path`, `detail`), `inputDigest`; when true, `records` (each `id`, `verdict`, `operations` with a count per `set`, `note`, `depend`, `create`, `drop`); `document-revision/1` adds `round` and `participant` |
| `input-recheck` | `records`: frozen record id → `unchanged`, `changed` or `unknown`, read after the review |
| `artifact-unavailable` | `issues` |
| `change`, `change-after-checks`, `change-after-review` | a change snapshot; `change` is `{ok: false, detail}` when the change could not be read |
| `checks` | `exit`, `logPath`, `subject` (checked), `head`, `uncommittedDigest` |
| `checks-coverage`, `review-coverage` | `stale` (the subject moved), `checked` or `reviewed`, `current` |
| `review` | `ok`, `subject`, `usage`, `usageComplete`, `assistantStopReason`, `overshoot`, `providerConfig` (`before`, `after`, `changes`), `local`, `effortLookup`. When true: `findings` and `unverified` ([review](review.md)), `findingRefs` and `unverifiedRefs` (`finding-<sha256>`, `unverified-<sha256>` of subject, index and item), `verdict` (the reviewer's own word). When false: `reason` and, if captured during startup, `sessionId`; `usage`, `usageComplete`, `assistantStopReason` and `overshoot` are null when no session ran, and `providerConfig` is null when the review agent directory was never prepared |
| `verdict` | `outcome` (`passed`, `not-passed`, `incomplete`), `reasons`, `judges` |

A document review's `review` adds `packet` after `subject`: `inputDigest`, `digest`,
`rubricDigest` (of the rubric's bytes), `roleDigest` (of the critic's role instructions on
`document-revision/1`) and `packetDigest` (of the prompt as sent), or null when the sealed
files could not be read before the packet ([review](proposals.md#review)). On
`document-revision/1`, both `review-started` and `review` also bind `round`, `participant`,
`launch`, `roleDigest` and `requestedModel`. `review` carries `sessionId` (null or absent
when no session was observed) and, when the critic asked a question,
`clarificationRequested: true`.

A new `review` event records the disposition in `effortLookup` for both success
and failure. It is `{status: "assigned", arm: "medium" | "high"}` for a validated
assignment, or an object with just `status` for `inactive`, `excluded`,
`unsupported`, `local-high-only`, `not-attempted`, `lookup-failed` or
`not-applicable` (a document review, which never consults the helper).
`not-attempted` means review preparation or validation failed before lookup.
`lookup-failed` means invocation started and produced no validated disposition.
A completed disposition survives a later refusal. Historical events without the
field and attempts interrupted before the event have unknown lookup outcomes.

The original assignment lives in the task note. The review scope `argv` records
the requested `--thinking`, and `review-started.thinkingLevel` records Pi's
reported state. If startup stops on a mismatch, `review.reason` holds the two
compared values. Actual provider effort remains unknown.

## Revision events

Only a `document-revision/1` attempt writes these. The first two end the attempt `limit`
before a session starts; the rest follow round 1's one optional clarification
([revision and clarification](proposals.md#revision-and-clarification)). Each `-intent`
is logged before its external step and the matching event after its result is read back;
`reconciled: true` marks a step found already done. Every event from `question` on
also carries `questionId` (a UUIDv4, the id of the linked Tasks decision too).

| Event | Fields |
| --- | --- |
| `prompt-fit-refused` | `round`, `participant`, `check` (`worker-prompt-too-large`, `review-prompt-too-large`), `detail` |
| `deadline-exhausted` | `round`, `participant`, `deadlineMs`, `nowMs` |
| `question` | the whole question, fixed when asked: `round: 1`, `attempt`, `request` (`ref`, `id`), `subject` (round 1's document subject), `reviewDigest` (of the bound `review` event), `participant`, `criticSessionId`, `questionRoute`, `asked` (the `band.question` document), `decisionText`, `parkNextStep`, `deadlineMs`, `payload` (the Relay message) and `payloadDigest` |
| `question-park-intent` | `ref`, `next`, `decisionText` |
| `question-parked` | `decisionScope` (the decision's scope in Tasks), `reconciled` |
| `relay-ask-intent`, `relay-asked` | `route`, `payloadDigest`; `relay-asked` adds `state` (Relay's entry state) |
| `relay-ask-uncertain` | `route`, `error` |
| `question-answered` | `answerId`, `answer` (`answerId`, `outcome`, `values`), `answerDigest`, `decisionReplyText`, `settledAt` (epoch milliseconds) |
| `question-declined` | `answerId`, `settledAt`; a decline has no `question-closed` |
| `question-closed` | `reason` (`cancelled`, `parent-deadline-expired`, `relay-expired`, `relay-withdrawn`, `relay-entry-missing`, or `interrupted` from recovery), `atMs` |
| `relay-take-intent`, `relay-taken` | `answerId`, absent when the answer was a decline; `relay-taken` adds `state` (`pruned` when Relay no longer holds the entry) |
| `relay-withdraw-intent`, `relay-withdrawn` | `reason: "asker"` on the intent; `state`, as above, on the result |
| `decision-reply-intent` | `answerId`, `answerDigest`, `replyText` |
| `decision-replied` | `answerId`, `replyText`, `reconciled` |
| `decision-decline-intent`, `decision-declined` | none besides `questionId` |
| `decision-withdraw-intent`, `decision-withdrawn` | `reason`, as in `question-closed`; recovery logs only `decision-withdrawn` |
| `resume-claiming` | the fields of a fenced `claiming`, plus `decisionResolution` (`decisionId`, `outcome: "reply"`, `text`) |
| `resume-claim-publication` | the fields of `resume-claiming`, plus `result` as in `claim-publication` |
| `resume-claimed` | `ref`, `session` |
| `resume-claim-refused` | `ref`, `detail` (the tracker's refusal) |
| `cleanup-uncertain` | `target` (`relay-take`, `relay-withdraw`, `tasks-read`, `tasks-decision`: the step that could not be confirmed), `error` |

## Ending and recovery events

| Event | Fields |
| --- | --- |
| `reported` | `write` (`note` or `park`), `ref`, `ordinal` when a `source-write-intent` preceded it; a note adds `text` (and `origin: "external"` for a registration); a park adds `next`, `reason` (`review`, `environment`, `session`), and `reconciled: true` when recovery found the park already landed |
| `write-failed` | `write`, `ref`, `error`; `cause: "claim-lost"` when a valid observation shows the attempt no longer holds a live claim |
| `cleanup-failed` | `detail` |
| `error` | `message` |
| `ended` | `reason` (end reason), `detail` when one was given |
| `terminal-subject` | `subject` (no-artifact subject), logged after `ended` when no workspace was named, or for a document kind no `artifact` was recorded |
| `torn-tail-dropped` | `text`: the dropped bytes, up to 500 characters |
| `recovery-started` | `foundIn` (state when found), `runner` |
| `workspace-observation` | `path`, `exists`, `ownership: "unknown"` |

## Resolution events

Appended by `band run --retry` and `band resolve`; their decisions follow
[attempt resolution](attempt-resolution.md).

| Event | Fields |
| --- | --- |
| `retry-consumed` | on the predecessor: `grant` (reference), `replacement` (the new attempt id), and `reservation` when the replacement reserved capacity |
| `resolution-intent`, `retry-authorized`, `retry-revoked` | `decision`, `digest` |
| `resolution-published`, `retry-published` | `reference` |
| `artifact-captured` | `operationId`, `intent`, `subject` |

## Artifact manifest

`artifact-<uuid>.json` (mode 0600, created exclusively, fsynced) holds one canonical JSON
object and a newline: `schema` (1), `subject` (Git subject), `paths` (relative changed
paths), `retainedRefs` (`refs/band/artifacts/<attempt>/<tree>/<role>-<object>` for
`tree`, `head`, `start`, `review`, in that order). `manifestDigest` is the SHA-256 of the
canonical JSON with the subject lacking that field. A reader rejects other keys, another
schema, a subject unlike the `artifact` event's, an absolute or `..` path, bytes that are
not exactly that canonical form, a digest mismatch, and refs that differ, are symbolic or
no longer resolve to objects of the right type.

## Provider configuration

`providerConfig` lists `models.json` then `auth.json` from the session's agent
directory. Each entry has `name` and either `sha256`, `ino` and `ctimeNs`, or
`missing: true`, `notFile` (`directory`, `symlink`, `fifo`, `socket`, `block device`,
`character device`, `unknown`) or `unreadable` (the error code). `changes` names each
difference against the start: `missing`, `not a regular file (…)`, `unreadable (…)`,
`bytes changed`, `replaced (inode changed)`, `rewritten (ctime changed)`. Any change
makes the verdict `not-passed`.

The `review` event records both the prepared and final snapshots even if the
review stops before Pi launches. It records null if preparation never completed.
Older review events kept the initial snapshot in `review-started` when available.

## Local endpoint snapshots

`preflight.local` (`worker`, `reviewer`), `runtime-ended.local` and `review.local`
(`before`, `after`) hold null for a hosted role, otherwise `{ok: false, check, detail}`
with `check` one of `local-qualification`, `local-capability`, `local-endpoint`,
`local-identity`, `local-context`, or `{ok: true, snapshot}`. A snapshot has
`qualification` and `provider` (each `file`, `sha256`; `provider` also `id`), `model`,
`endpoint`, `piVersion`, `observed` (`ollamaVersion`, `modelDigest`, `quantization`,
`contextLength`, `parameters`, `capabilities`) and `qualified` (`server`, `usage`,
`limitations`: settings the endpoint cannot show, copied from the qualification).


## Named review routes

The `preflight` event records the requested alias, resolved harness/model and
recipe and qualification digests. Included funding evidence carries the
control kind, reference, validity and observed allowance. Private paths,
account identifiers and raw auth output stay outside the public funding fields.

`review-snapshot.json` indexes ordinary blob bytes under `review-data/files/`.
File aliases bind the resolved blob and symlink target. Gitlinks bind an opaque
commit. `review-submit-intent` has `reviewRoute`, `reviewFunding`, `packet`,
`requestedId` (the native session ID band asks for) and `requestedEffort`. It is
durable before native spawn and reserves the attempt's sole possible review submission.
`review-started` has `model`, `reviewRoute`, `packet`, `sessionId` (the corroborated
native session ID), `requestedEffort`, `observedModel` and `observedEffort`.

`review` keeps the fields above and adds `reviewRoute`, `reviewFunding`, `packet`,
`nativeRef` (`<harness>:<session id>`, or null), `observedModel`, `requestedEffort`,
`observedEffort`, `measures`, `sessionPossiblyConsumed` (0 or 1), `cancelRequested`,
`cancelAcknowledged` (or null) and `exit` (or null). The `review` that recovery writes for
an interrupted submission has these with `ok: false`, `subject`, `reason` and
`usageComplete: false`, and none of the other fields above. Each of the `measures` carries
a value, unit, provenance and completeness. The token and list-price streams are separate
from measured cash and subscription debit.
An interrupted intent accounts for one potentially consumed session. Recovery
stops the scope, records available evidence, and ends the attempt. A separate
source decision can authorize a new attempt.


### Offline review fixture evidence

A review card slot keeps its own attempt under the card's private output directory. Its
`created` has `offlineFixture` (false on the native card), `card` (SHA-256), `slot`,
`runner` and, on a native or Codex card, `approval`. On `manual-baseline` its
`review-started` has only `sessionId`, except on the Codex card below. Its final event has
the slot result: `ok`, `reason` (or null) and `evidence` (or null: what the harness
reported, with `stop`, `detail`, `sessionId`, `model`, `effort`, `usage`, `acknowledged`,
`acceptedOutputBytes`, `text` and `exit`; the native card adds `nativeCard`).

The [supervised native Claude card](review.md#supervised-native-claude-card) ends with
`native-review-ended`: the slot result with `evidence.text` null, `receipt` (the portable
receipt, which holds digests, limits, `outcome`, `cleanup` and sanitized observations),
`inconclusive` and `providerSettlement: "unknown"`. When the reviewer replied,
`native-private-reply` precedes it with the raw reply as `text`; it stays in the private
attempt.

The [offline Claude card](review.md#offline-claude-qualification-card) and
[offline Codex card](review.md#offline-codex-qualification-card) record
`offline-review-ended` with the slot result, optional harness evidence,
cleanup, `inconclusive` and `providerSettlement: "unknown"`. Card-specific
`limit:turns` and `limit:output` describe turn exhaustion and the combined byte
ceiling. `acceptedOutputBytes` counts bytes accepted across stdout and stderr.
A matching fixture acknowledgement observed during cancellation sets
`acknowledged: true`. Missing acknowledgement remains null and a local process
exit remains separate from provider settlement.

On a Codex fixture card (schema 3), `review-started` is written on both the
manual path (`manual-baseline`) and the routed path (`band-completion`,
`band-cancellation`) as soon as `thread.started` binds the UUID `thread_id`.
It carries `sessionId` (the `thread_id`), `nativeRef` (`codex:<thread_id>`),
`observedModel: null` and `observedEffort: null`, because the Codex `exec`
stream reports neither model nor effort (on the routed path the requested
model is in `reviewRoute` and `model`). There, `review-submit-intent` precedes
`review-started` with `reviewRoute.harness: "codex"`,
`reviewRoute.funding: "offline-fixture"` and `reviewFunding: null`.
`offline-review-ended` repeats `nativeRef` (`codex:<thread_id>`, or `null` when
the run stopped before an identity arrived) and carries `evidence.model: null`,
`evidence.effort: null` and `evidence.codexCard` (`items`, separate `counters`
for cached, cache-write and reasoning tokens not added to `input_tokens +
output_tokens`, decoded confinement `attempts`, and `mismatch`). An all-zero
`turn.completed.usage` object records `unknown` token completeness rather than
a measured zero; quota debit and cash remain `unknown`. The card's state
journal records a bounded `preflight` scope (`preflight`, `launch`, `settle`)
before `reserve` on every Codex admission, and `reserve` binds the `control`
digest and validity interval.
