# Offline development

Type: protocol, data model; document types 1. This covers `band development`: a supervised run of
one offline development attempt under Autonomy's confinement, a delegated start under
an operator-issued grant, how each is inspected, cancelled and declined, and how a
delegated attempt is reconciled, with the exits of every command. It also covers what an
attempt keeps: its store, its event log with every field, and the receipts the reader
accepts. The protocol and the event log are currently unversioned; the protocol uses
Autonomy's v2 development run, and the receipt reader accepts Autonomy version 2 records
only. Participants: the operator, Band, Autonomy (its supervisor, receipts and delegation
issuer), the actor it confines, and Relay for launch admission. The
[attempt record](attempt-record.md#event-log) defines the log's line format, and the
separate record of a `band run` attempt;
[attempt resolution](attempt-resolution.md#supervised-development-decline) owns the
decline; [attempts](attempts.md) is the separate protocol of `band run` and defines the
quiet-host holds both share.

## Command

```sh
band development run --autonomy <absolute-executable> --repository <local-path> --base <full-oid> --deadline <seconds> [--fail-after-bundle]
band development run --autonomy <absolute-executable> --repository <local-path> --base <full-oid> --deadline <seconds> --delegation <id> --grant-digest <sha256> -- <actor argv...>
band development inspect <attempt-id>
band development reconcile <attempt-id>
band development decline <attempt-id> --candidate-sha256 <digest>
```

Select a trusted executable that supports Autonomy’s v2 development run,
and pass a full lowercase SHA-1 or SHA-256 commit ID and a positive finite
deadline in seconds. For example, pass an absolute Autonomy launcher path as
`"$autonomy_executable"`, the local checkout as `"$local_repo"`, and run
`band development run --autonomy "$autonomy_executable" --repository "$local_repo" --base "$full_oid" --deadline 10`.
The built-in actor creates a fixed empty commit and exports its incremental
bundle. `--fail-after-bundle` asks the actor to exit unsuccessfully after
export, so the complete scratch bundle stays in Autonomy’s quarantine custody.

Band launches Autonomy with a private report descriptor and separate actor
streams. The attempt owns its home, config, state and cache directories.
Autonomy confines and supervises the actor, validates the bundle, and
publishes the protected disposition. Band checks that the private allocation
matches the requested repository, base and deadline and records the run ID
and exact grant and terminal receipt digests. A missed report can be recovered
from the unique protected allocation. A clean disposition with a verified
digest chain permits reconstruction from the two retained bundles in a
private bare Git receiver. An `idle` disposition means the actor declared it
found nothing to do: the attempt ended with proven containment, no findings
and no candidate. Band reports it as ended and ineligible with reason `idle`,
not as a failure, and never reconstructs anything for it. Worktree bytes, refs and task status belong to
the source. The receiver uses its own configuration and the staged bundles,
so inspection still works after the source ref moves.

Each command emits one JSON object with `attemptId`, `ended`, `runId`,
`disposition`, `eligible`, `candidate`, `judgment`, `reason`, `detail` and
`delegation`. Only an eligible result has a `candidate`, carrying the `tip`
and the receipt’s `sha256`. Use that SHA-256 to [decline the candidate](attempt-resolution.md#supervised-development-decline).

| Command | Exit |
| --- | --- |
| Run | 0 eligible, 2 refused, 3 quarantined, 4 unwired, 5 idle (nothing to do, no candidate), 6 not allocated (a delegated start was used and Autonomy allocated no run), 7 held by a [quiet-host hold](attempts.md#quiet-host-holds), 130 cancelled, 1 unfinished or unverifiable |
| Inspect | 0 verified ended result, 2 invalid input, 1 unavailable, unfinished or unverifiable |
| Reconcile | As run for the result it reaches; 2 for a supervised attempt, which it refuses |
| Decline | 0 committed or exact replay, 2 invalid input, ineligible verified result or lock refusal, 1 unavailable, unfinished or unverifiable |

## Failures and cancellation

SIGINT and SIGTERM request cancellation. Band waits for the private run
identity, asks `autonomy run stop <run-id>` using the same state and cache,
and tracks the supervisor until it closes or the stop grace expires.
After reaping the supervisor, Band gives held local pipes one second to
drain. A pipe that stays open prevents eligibility and leaves the
protected evidence available for recovery.
Autonomy’s disposition and Band’s cancellation are separate facts.
Cancellation before Band’s terminal append prevents eligibility even
when Autonomy closed cleanly. If containment or close is unconfirmed, the
attempt retains its evidence for attended recovery. After confirming the
supervisor is gone, use the `autonomy run close <run-id>` command and the
private environment shown in the run’s diagnostic. A Band attempt without
a settled ending stays ineligible.

## Delegated development starts

With `--delegation`, `--grant-digest` and the granted command after `--`, Band
starts one model-free run under an operator-issued Autonomy delegation instead
of the fixture actor. The three go together; `--fail-after-bundle` belongs to the
fixture and is refused with them. The ID matches `[A-Za-z0-9_-]{1,64}`, the
digest is 64 lowercase hex digits, and the command has 1 to 64 arguments of at
most 32,768 bytes of UTF-8 in total. Everything after the first `--` reaches
Autonomy verbatim, including arguments that look like Band's own flags; Autonomy
compares it with the grant's commands. Band reads no policy here and adds no
switch: the operator's grant, which names the systemd user service Band runs in,
is the only gate, and Band's flags can only narrow it.

The attempt's ULID is the `--attempt` value Band gives Autonomy, used once. Before
any start, Band asks `autonomy delegation report <id> --attempt <attempt>` in the
attempt's private environment and pins the store that answered beside the digest.
It refuses, with the start unused, when the report is unavailable, its digest
differs, the grant is closed or has no starts left, or the reply or the logged
facts leave no room for the row a later report can add. A row that already
exists for the attempt is a conflict: nothing launches, and the attempt ends
`unverifiable` with `start` `conflict`. Band then writes a launch marker, spawns
`autonomy run --development --delegation <id> --attempt <attempt> … -- <argv>`,
and records the supervisor's identity. The supervisor is Band's direct child, so
the `--autonomy` executable must be Autonomy itself or replace itself with it in
place.

`delegation` in the JSON is null for a supervised attempt, or carries `id`,
`grantDigest` and `start`: `unused`, `consumed`, `conflict`, or `unknown` until the
issuer or the receipts settle it. A verified run header proves a consumed start
without the issuer. After the supervisor is reaped, Band judges the attempt from
its receipts first and asks the issuer only when they cannot settle it, in the
order [reconciliation](#reconciling-a-delegated-attempt) states. A supervisor exit
2 with no run and no row ends `refused` and unused; with a `not-allocated` row it
ends `not-allocated`, consumed, exit 6. `idle` ends ineligible with one start
used. Band starts nothing in response to any ending, and two identical
invocations are two attempts that may each use a start.

## Reconciling a delegated attempt

```sh
band development reconcile <attempt-id>
```

`reconcile` is the write path for an unfinished delegated attempt; `inspect` stays
read-only and projects `delegation.start` from the log (an ending's, else
`consumed` once the log holds header or issuer proof, else `unknown`). `run`
applies the same steps once, inline, after it reaps the supervisor. `reconcile`
refuses a supervised attempt, which keeps its attended recovery, and
writes nothing. It exits as `run` does for the result it reaches.

1. It takes the attempt lock without waiting. A held lock means the runner is
   alive: it reports `unfinished` and writes nothing. An ended delegated attempt returns its
   result and writes nothing. A log that names another attempt ID than its
   directory is `unverifiable`, with nothing written or asked.
2. It proceeds only on the host that created the attempt; elsewhere it reports
   `unfinished` and writes nothing, since that host's lock and processes are not
   visible here. With no launch marker the spawn never happened, and the attempt
   ends as the recorded pin check decided, without the issuer: `refused` and
   unused, `unverifiable` with `conflict`, or `unverifiable` and unused. Past the
   marker it proceeds only when Band recorded its observation of the supervisor
   (after reaping it, or after failing to spawn it), the boot has changed, or the
   recorded supervisor is no longer that live process (a zombie counts as gone). Otherwise it reports `unfinished` and writes nothing,
   which is also the case for an attempt that died between the marker and the
   supervisor's identity until the boot changes.
3. It reads the attempt's own receipts first. A run header that verifies, or the
   log's record that Band verified one, proves a consumed start. A verdict that
   fails verification, names another store, or contradicts a recorded supervisor
   exit ends `unverifiable` without the issuer; one beside an agreeing recorded
   exit ends as its disposition.
4. Otherwise it asks `autonomy delegation report <id> --attempt <attempt>` and
   reads the answer against the receipts. A report counts only when its digest and
   store equal the pins. A `not-allocated` row ends `not-allocated`, consumed,
   exit 6, with the leftover directories in the detail; Band deletes nothing. An
   `unfinished` row for the run gets exactly one bounded `autonomy run close`, then
   fresh reads of both receipts, and a new report only when they leave the
   attempt open. Where Band recorded the supervisor's exit, the closed verdict is
   judged against it: inline, that exit contradicts the closed run, which ends
   `unverifiable`; in recovery with no recorded exit it ends as its disposition.
   Either way the start is consumed and the attempt is ineligible. A `running` row, an unavailable
   report or one from another store leaves the attempt unfinished. A verdict that
   verifies and equals the issuer's settled row ends as that disposition, and a
   clean candidate is verified and reconstructed before it is eligible.

A recorded operator cancellation ends `cancelled`, and a recorded supervision
timeout or contradiction ends `unverifiable`, whichever source confirmed the
verdict; neither changes `start`. A run the pinned store does not account for is
a store conflict, consumed and never eligible. With no verdict it stays
unfinished and is the operator's to settle: the detail names the attempt, the run,
the pinned store and the store that answered, and Band runs no `run close` there.
Reconciliation runs only `delegation report` and `run close`; it never launches a
run, never reuses the attempt ID and never creates an attempt. A pass that ends
nothing records at most one differing report observation, at most 32 in all, so
an attempt checked many times can still settle and be inspected.

## Offline development attempts

A `band development run` attempt uses
`$XDG_STATE_HOME/band/development-attempts/<id>/` (under
`$HOME/.local/state` by default) and the same fsynced append-only
[event log](attempt-record.md#event-log) format as `band run`.
The lock covers launch, terminal recording and a single local judgment.
Autonomy writes receipts under `state/verifiably-autonomy/runs/<run-id>/`
and scratch under `cache/verifiably-autonomy/scratch/<run-id>/`. Both are
inside the Band attempt. The bounded `autonomy-stderr.log` is diagnostic.

| Event | Development fields |
| --- | --- |
| `created` | `mode: "development"`, canonical `request` (executable, repository, base, deadline and fixture mode), [`runner`](attempt-record.md#shared-values) |
| `state` | `state: "preparing"`, always the second event and the only `state` event |
| `autonomy-run` | `runId` from the private protected allocation |
| `cancellation-requested` | `cause` of `operator` or `supervision-timeout` |
| `autonomy-disposition` | `runId`, `disposition`, `dispositionSha256`, `grantSha256`, `candidateSha256`. Digests cover exact file bytes. Grant and candidate digests can be null as defined by the producer. |
| `development-diagnostic` | bounded diagnostic `detail`, independent of the eligibility check |
| `ended` | `reason` of `settled`, `refused`, `cancelled` or `unverifiable`, `supervisorExit` and `detail` |
| `development-declined` | `runId` and `candidateSha256` of the declined receipt |

A delegated attempt (`band development run --delegation`) adds these events and
fields; a supervised log carries none of them and replays as before.

| Event | Delegated fields | Written |
| --- | --- | --- |
| `created` | `request` gains `delegation: { id, grantDigest, attempt }` and `actor`, the granted argv | As above; the line is at most 256 KiB |
| `delegation-pin` | `outcome` (`pinned`, `refused`, `conflict`), `detail`, `report` (report facts or null) | Once, before any spawn |
| `launching` | none | Once, durable, immediately before the spawn |
| `autonomy-supervisor` | `pid`, `startTicks`, `bootId`, `host` | Once, immediately after the spawn |
| `supervisor-observed` | `supervisorExit`, `escalated`, `failure` | Once, after the supervisor is reaped (or failed to spawn) and before settling; once written, recovery treats the supervisor as gone |
| `autonomy-run` | `runId` | The first time Band verifies the run header |
| `delegation-start` | `report` (facts with this attempt's row) | Once: the first pinned-grant row seen while the log has no `autonomy-run` |
| `delegation-report` | `report` (facts or null), `unavailable` (string or null) | A report after which the attempt stays unfinished; only when it differs from the last, at most 32 |
| `ended` | `reason` adds `not-allocated`; adds `start` (`unused`, `consumed`, `conflict`) and `report` | Once, with the report the ending relied on |

Report facts are `{ sha256, grantDigest, storage: { path, device, inode }, closed,
startsLeft, start }`, where `start` is null or `{ run, allocated, outcome,
dispositionSha256, leftover }`; `sha256` covers the issuer's exact reply bytes.
They never hold the grant body and serialize to at most 48 KiB. The pinned store
is the `storage` of the `pinned` `delegation-pin`. `autonomy-run` is header proof
and `delegation-start` issuer proof that a start was consumed: either keeps
`start` consumed for good. Every delegated event other than `created` is at most
64 KiB with any detail cut to 1,024 bytes, so a log holds `created` and at most
45 other events, under 4 MiB and inside the reader's 8 MiB bound. A delegated log
never carries `development-diagnostic`.

The audit enforces what each event needs before it: `delegation-pin` before
`launching`, and `launching` only after a `pinned` check; `launching` before the
supervisor, run, report and disposition events; `supervisor-observed` after
`launching` (a supervisor that could not be spawned has no `autonomy-supervisor`);
`autonomy-disposition` after `autonomy-run`.
`autonomy-run` may come before or after `supervisor-observed`, `delegation-start`
and any `delegation-report`. `refused` needs `unused`; `unused` is refused beside
header or issuer proof; `not-allocated` needs `consumed` and no disposition; a run
with no disposition ends only `not-allocated`, `unverifiable` or `cancelled`; and
`settled` needs a disposition and either the agreeing supervisor exit or a null
exit with `report` holding a row equal to the receipts' run, outcome and digest.

The protected disposition and linked receipt bytes hold the Autonomy
execution evidence. The receipt reader accepts Autonomy version 2 records
only (`run.json`, `grant.json`, `candidate.json` and `disposition.json`),
checks the pool byte and inode limits, `/sys/fs/cgroup` denial and boolean
`containment_proven` (`true` for a clean candidate or an idle verdict), and
requires `no_candidate_sha256`: a digest for `idle` (with a grant digest, no
findings and a null candidate digest) and null for every other disposition.
On the delegated
path the reader requires `approval: "delegation"` with matching attempt ID,
pinned grant digest and actor cgroup bounds. Band records its ending only
after its supervisor observation settles. For a clean result it also checks
the linked grant, walk, candidate and exact bundles, and reconstructs the
recorded tip before recording a settled ending. The Band reader treats a
torn log as unavailable and leaves the bytes intact. The task-backed attempt
reader and recovery use their own store under `band/attempts/`.

## Tests

Band’s focused tests exercise the real CLI with a
controlled supervisor fixture and actual Git reconstruction. The separate
offline Autonomy rehearsal verifies the full confined path.
