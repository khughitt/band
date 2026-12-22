# Attended artifact review

Type: protocol, data model; document types 1. This covers `band artifact-review`: how a controller
submits a frozen artifact for review, what binds the request to its authority, what
inspection returns, how permits, acknowledgment and cancellation settle it, and the
command's exit codes. It also covers what an attempt keeps: its events in the admission
journal, its log and its output store. The protocol, the attempt log and the output store
are currently unversioned; the admission journal accepts entry version (`v`) 1 only.
Participants: the Flows controller (the source, which owns the verdict and publication),
Band, and the reviewers it starts, one lead and an optional specialist.
[Policy and grants](policy.md#attended-artifact-review) defines the authority file.
[Attempts](attempts.md) is the separate protocol of `band run`, whose own review is
described in [review](review.md).

## Command

```sh
band artifact-review submit <request.json>
band artifact-review inspect <dispatch-key>
band artifact-review cancel <dispatch-key> <expected-namespace> <expected-binding-digest>
band artifact-review permit <dispatch-key> <attempt-id> <output-sha256>
band artifact-review ack <dispatch-key> <source-result.json>
```

The Flows controller supplies a source-issued `dispatchKey` and `work` with
`source` (task ID), `invocation`, `repository`, full Git `base` and `tree`,
`flowRev`, `kindRev`, `authorityRef`, and `requiredReads` (paths in the frozen
tree). It pins `packet`, `role` and `rubric` with absolute `path` and
`sha256` pairs. The packet carries the frozen diff, acceptance criteria and
check evidence. `flowRev` and `kindRev` are SHA-256 pins. `team` may select
`lead` and `testEvidenceSpecialist` by route alias. The kind selects
`pi-hyper-readonly` by default. A two-reader review reserves both launches
before the specialist starts and waits for that reader to exit before the
lead starts. When approved, an `assignment` with `ref` and `level` applies
to the lead only. See [attended authority](policy.md#attended-artifact-review).

Supply `expectedNamespace` from the source slot's journal pin and
`expectedBindingDigest` from the canonical digest of
`{requestDigest, authorityDigest, participants}`. The request digest covers the
decoded work, key, team and assignment. The authority digest covers the
normalized grant. Participants carry the ordered slots, route pins and requested
effort. Band compares its independently resolved binding before admitting a key
or starting a participant.

Identical submissions return the durable attempt and its current state.
`inspect` returns `absent` with the namespace after reading an intact journal.
Cancellation of an absent key persists a `cancelled-before-admission` receipt with
the key, binding digest, namespace and journal sequence. The fence holds no
capacity and rejects conflicting or delayed admission after restart. An admitted
key uses the existing stop and drain path. Attempt inspection's
participant entries record the selected route and native session, launch
intent, process exit, requested and observed effort, required reads, and
usage when known. A sealed lead handoff includes `outputBase64` and
`outputDigest` (SHA-256), native identity and the specialist's sealed
report and digest when used. Flows validates the verdict and owns the
review round and publication.

## Failures, permits and stops

Request the permit for the exact handoff before making a source write.
A prior stop permanently denies that permit. A stop after a permit
preserves its digest and holds the review until the source delivers a
durable outcome. After Flows reopens its source receipt, send
`{"permit": <returned permit>, "publication": {"outcome": "published" | "refused", "receiptDigest": "<sha256>"}}`
to `ack`. Exact repeats recover the same decision. A transient source
error leaves the permit unresolved. After interrupted cleanup, repeat
`cancel` to reconcile drain; the journal keeps execution liability
until the participant's exit or drain is confirmed.

Each command prints one JSON object and exits 0, with these exceptions:

| Case | Output | Exit |
| --- | --- | --- |
| A refused or malformed request, wrong arguments included, or any failure while handling one | `{"status": "refused", "detail": "<message>"}` | 2 |
| `submit` of an attempt that is stopped without a permit, a repeated submission included | the attempt as `inspect` returns it, with `status` `stopped`, or `draining` while a participant may still run | 2 |
| Setup fails before the request is read, such as a missing policy file or admission namespace | no JSON; `band: <message>` on stderr | 1 |

`inspect` and `cancel` exit 0 for a stopped attempt, and `submit` exits 0 when it
returns a `cancelled-before-admission` receipt, so read `status` as well as the exit code.
A `refused` result can follow a stop that the journal already recorded: `inspect` the
key before deciding what to do next.

## Attended artifact review attempts

### Journal events

The admission journal records `artifact-review` events under the source
dispatch key. Admission pins the full request and authority digests,
participant order and exact route digests before any participant starts.
Each participant records launch intent, a native session observation, and
completion evidence. The checksummed journal and the usual admission lock
serialize launch, stop, publication permission and source acknowledgement.
The permit identifies its namespace and sequence, the key and attempt,
the binding and output digests, and the authenticated lead.
A cancelled-before-admission event fences a bound key in the same journal without
allocating an attempt or holding capacity. Its namespace and journal sequence
identify the terminal stop for source recovery.

Each journal line is one entry: `v` (1), `seq`, `prev` (the previous entry's checksum),
`event` and `checksum`. An artifact review's `event` has `type: "artifact-review"`, `key`
(the dispatch key) and `action`, whose `type` is one of:

| Action | Other fields | When |
| --- | --- | --- |
| `admitted` | `binding` (below), `reviewIds` (attempts awaiting review that the submitter supplied, counted against the review cap beside the journal's own holds; `band artifact-review` supplies none, so it is empty) | first submission of a key |
| `cancelled-before-admission` | `bindingDigest` | `cancel` of an absent key |
| `launch` | `slot` | before a participant starts |
| `native` | `slot`, `native` | its native session is observed |
| `completed` | `slot`, `completion` | its processes are confirmed drained |
| `stop` | `reason`: `cancelled`, `deadline`, `revoked` (the authority is gone or changed) or `participant-failed` | the attempt stops, once |
| `drained` | `digest` of the drain evidence | after a stop, a participant without a completion is confirmed gone |
| `publishing` | `outputDigest` | `permit` is granted |
| `acknowledged` | `permit`, `publication` | `ack` is accepted |

| Value | Fields |
| --- | --- |
| `slot` | `lead` or `testEvidenceSpecialist` |
| `binding` | `attempt`, `source` (task id), `requestDigest`, `bindingDigest`, `authorityRef`, `authorityDigest`, `deadlineMs`, `input`, and `participants[]` in launch order, each `slot`, `route` and `effort` (`medium` or `high`) |
| `input` | `tree`, `base`, `packetDigest`, `roleDigest`, `rubricDigest`, `flowRev`, `kindRev`, `invocation`, `assignmentRef` (or null) |
| `route` | `name`, `harness`, `model`, `digest`, `maxChargeMicros` |
| `native` | `session`, `model`, `effort` (observed, or null) |
| `completion` | `exit`, `usage`, `readPaths`, `outputDigest` (null when the output was not usable), `specialistDigest` (the specialist report the lead was given, or null) |
| `permit` | `namespace`, `sequence` (of the `publishing` entry), `key`, `attempt`, `bindingDigest`, `lead` (its `native`), `outputDigest` |
| `publication` | `outcome` (`published` or `refused`), `receiptDigest` |

### Attempt log and output

The attempt log and mode-0400 output bytes live under
`artifact-attempts/<attempt-id>/` next to the code attempt store. Inspect
verifies handoff bytes against the journal. Native errors and late output
remain available as local attempt evidence. An uncertain launch is held
for drain, and an unresolved permit is held for source reconciliation.

`events.jsonl` follows the [attempt log's format](attempt-record.md#event-log), `type` and
`at` included, with these events:

| Event | Fields |
| --- | --- |
| `created` | `item` (`source: "artifact-review"`, `ref` the source task id), `dispatchKey`, `bindingDigest`, `runner` ([shared values](attempt-record.md#shared-values)) |
| `state` | `state: "preparing"` |
| `artifact-participant-result` | `slot`, `native` (or null), `reads` (the paths it read), `exit`, `usage`, `outputDigest` (of the sealed output, usable or not; null without any), `drained` |
| `artifact-review-interrupted` | `detail`: why the attempt stopped before a usable handoff |
| `torn-tail-dropped` | `text`: the unfinished last line that `cancel` removed |

## Offline fixture

The offline controller in `tests/fixtures/artifact-review.ts` exercises
submission through the same command handler, with scripted Pi and Claude
routes. The installed command can inspect and arbitrate those receipts in
the same local namespace. New live submissions require a qualified
participant runtime. The fixture confines state, task writes and Git
settings to disposable test directories. Its real tracker write is evidence
for a Flows integrity check. The read-only Tasks wrapper exits 3 on the
ordinary write command and is advisory.
