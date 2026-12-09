# Attempts

Type: protocol; document types 1. This covers one supervised attempt end to end
(`band run` from admission through claim, worktree, baseline, worker, checks and review
to the park), `band recover`, the locks, each child's environment, and the failures.
An attempt of a document kind shares admission, claim, park and recovery but takes no
worktree, baseline or checks: [proposals](proposals.md) covers its freeze, worker,
validation, review and verdict. The protocol is currently unversioned. The
[attempt record](attempt-record.md) is the data model of what an attempt writes;
[policy and grants](policy.md) defines what an attempt may use;
[attempt resolution](attempt-resolution.md) owns judgments, retry grants and
integration after it ends; [sweep](sweep.md) reports which tasks could be
attempted next. Participants: the person running band, band, the tasks tracker (the
source), git, the systemd user manager, and pi as worker and reviewer.

## Ownership

Band owns running the attempt: its identity, its record and its references to what
happened. The source owns what the work means and whether it succeeded. Band claims,
notes and parks the task, never closes, merges, pushes or deletes a worktree, and never
retries on its own. A `passed` verdict is evidence for the person, not acceptance.

## Command

```sh
band run <task-id> [--kind code-xs] [--retry <decision-id>] [--model provider/model] [--review-route NAME]
  [--base <rev>] [--review any-change] [--max-usd N] [--max-tokens N] [--max-wall-seconds N]
band resume <attempt-id>
band cancel <attempt-id>
band recover
```

- `--kind` names the kind file (default `code-xs`); `--model` another granted worker.
- `band resume <attempt-id>` reconciles a `document-revision/1` clarification question, reacquires the fenced Tasks claim after a validated Relay answer, and runs round 2 ([proposals](proposals.md#revision-and-clarification)).
- `band cancel <attempt-id>` fences cancellation in the admission journal before stopping any owned scope of a `document-revision/1` attempt, reporting `requested`, `acknowledged` and `stopped` separately.
- `--base <rev>` starts the worktree at a commit on the default branch instead of its
  tip (not starting with `-`); review covers the change from that commit.
- `--review any-change` reviews any change whose checks ran to an exit or their
  ceiling, not only a settled worker's with passing checks; the verdict rules stand.
- `--max-usd`, `--max-tokens`, `--max-wall-seconds` narrow the worker budget
  ([grants](policy.md#grants)); a value that is not a positive number exits 2.
- `--retry <decision-id>` consumes one single-use retry authorization. Kind, model,
  base, review mode and budgets come from it, and an explicit flag that differs refuses
  with `retry-constraints-changed`. A consumed grant reports `retry-consumed` and its
  replacement instead of starting another attempt.
- A document kind (`--kind curation-proposal` or `--kind curation-revision`) takes none of `--retry`, `--base`,
  `--review` and `--review-route`: each refuses `option-unsupported` before an attempt
  exists ([proposals](proposals.md#kind-and-grant)).

`band run` prints one JSON object (`attemptId`, `ended`, `verdict`, `reportPath`,
`detail`, `exitCode`, `recovered`, and `launch` once [launch admission](#quiet-host-holds)
let it start); [end reasons](attempt-record.md#end-reasons) give
its exit codes. Some exits print no JSON, only a message on stderr: usage errors
(including a bad `--review`, `--review-route` or budget value), a missing policy and a
failure to set up its dependencies (such as `tasks` or `pi` not found on `PATH`) exit 2,
and an unexpected error exits 1. SIGINT or SIGTERM cancels the attempt; a second signal
exits 130 at once, with no JSON. `band recover` prints one JSON line per unfinished attempt (`id`, `case`, `ended`,
and `skipped`, `retry`, `error` or `issues`) and exits 1 if any has an `error`.

## Supervised offline development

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
| Run | 0 eligible, 2 refused, 3 quarantined, 4 unwired, 5 idle (nothing to do, no candidate), 6 not allocated (a delegated start was used and Autonomy allocated no run), 7 held by a [quiet-host hold](#quiet-host-holds), 130 cancelled, 1 unfinished or unverifiable |
| Inspect | 0 verified ended result, 2 invalid input, 1 unavailable, unfinished or unverifiable |
| Reconcile | As run for the result it reaches; 2 for an unfinished supervised attempt, which it refuses |
| Decline | 0 committed or exact replay, 2 invalid input, ineligible verified result or lock refusal, 1 unavailable, unfinished or unverifiable |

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

### Delegated development starts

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

### Reconciling a delegated attempt

```sh
band development reconcile <attempt-id>
```

`reconcile` is the write path for an unfinished delegated attempt; `inspect` stays
read-only and projects `delegation.start` from the log (an ending's, else
`consumed` once the log holds header or issuer proof, else `unknown`). `run`
applies the same steps once, inline, after it reaps the supervisor. `reconcile`
refuses an unfinished supervised attempt, which keeps its attended recovery, and
writes nothing. It exits as `run` does for the result it reaches.

1. It takes the attempt lock without waiting. A held lock means the runner is
   alive: it reports `unfinished` and writes nothing. An ended attempt returns its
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

[Attempt record](attempt-record.md#offline-development-attempts) describes
the retained files. Band’s focused tests exercise the real CLI with a
controlled supervisor fixture and actual Git reconstruction. The separate
offline Autonomy rehearsal verifies the full confined path.

## Attended artifact review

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

Request the permit for the exact handoff before making a source write.
A prior stop permanently denies that permit. A stop after a permit
preserves its digest and holds the review until the source delivers a
durable outcome. After Flows reopens its source receipt, send
`{"permit": <returned permit>, "publication": {"outcome": "published" | "refused", "receiptDigest": "<sha256>"}}`
to `ack`. Exact repeats recover the same decision. A transient source
error leaves the permit unresolved. After interrupted cleanup, repeat
`cancel` to reconcile drain; the journal keeps execution liability
until the participant's exit or drain is confirmed.

The offline controller in `tests/fixtures/artifact-review.ts` exercises
submission through the same command handler, with scripted Pi and Claude
routes. The installed command can inspect and arbitrate those receipts in
the same local namespace. New live submissions require a qualified
participant runtime. The fixture confines state, task writes and Git
settings to disposable test directories. Its real tracker write is evidence
for a Flows integrity check. The read-only Tasks wrapper exits 3 on the
ordinary write command and is advisory.

## Quiet-host holds

A quiet-host hold (Relay's `docs/questions.md`,
"Launch admission") quiets the host so one named session can run alone. Band is an
optional consumer: before a command starts work that competes for the host it asks
`relay quiet-host enter <launch-id> --pid <band pid> --label <text>`, and once that
work has ended it sends `relay quiet-host leave <launch-id>`.

- **Which commands.** `band run` (every kind), `band resume`, `band science-action`
  (`start`, `resume`, `deliver`) and `band development run`. Each invocation is one
  launch with a fresh UUID, entered before Band's own admission (the item lock and
  recovery of `band run` come first) and before its first competing process, and left
  in its outermost cleanup however the work ends, `waiting` included. Read-only and
  recovery commands (`inspect`, `reconcile`, `recover`, `sweep`, `cancel`) ask
  nothing. The operator scripts under `scripts/` start their own servers and
  reviewers without asking; a `band run` they start asks as usual.
- **Held.** An active hold withholds the launch: nothing starts and nothing is
  reserved or claimed. The command reports `held` with each hold's id and expiry
  (`quiet-host-held: <id> until <ISO time>, ...`) and exits 7. Band does not wait: run
  the command again after the hold ends, which rechecks every hold and Band's own
  admission, authority included.
- **Unknown.** When Relay cannot tell (no service, a Relay without launch admission,
  `relay` not on `PATH`, an unreadable reply) the work starts and the output says so:
  `launch` carries `state: "unknown"` and its `cause`. Until quiet-host is switched on
  every launch is unknown.
- **Refused.** A refusal (`CAPACITY`, `BINDING_UNCONFIRMED`, `ID_CONFLICT`,
  `INVALID_INPUT`) refuses the command at start with the code in its detail.
- **Reported.** An admitted or unknown launch appears as `launch` in the command's
  output: `id`, `state`, `cause` when unknown, and `leave` (`ended: left`, `not
  admitted`, or why it is unknown). A failed `leave` is reported, not retried.

Work admitted before a hold opened keeps running; Relay counts it as busy until it is
left. The launcher is the Band process, so a killed Band (or a unit stop that failed)
can leave scope units running after Relay ends the launch as `launcher gone`, until
`band recover` stops them. Band passes Relay its own environment plus
`RELAY_STATE_DIR`.

## Preflight

Nothing is written to the source for this attempt before its claim. In order:

1. Take the item lock and recover the task's unfinished attempts (as `band recover`),
   then ask [quiet-host launch admission](#quiet-host-holds).
2. Read the task (`tasks show --no-fetch`), policy, retry grant, kind, request identity
   and the task file's blob in the records repository; create the attempt (`created`).
3. Re-read the resolution (a changed task or request is `source-changed`) and assess
   earlier attempts (`retry-admission`): touched history needs `--retry`, [review
   capacity](policy.md#review-capacity) needs room, and no other admission issue of
   [attempt resolution](attempt-resolution.md) may stand. Lock a retry's predecessor.
4. Observe the destination tip (a change kind only) and checkout. When Tasks records
   and code share a Git repository, the checkout must be clean. With separate records
   Band can bind unchanged uncommitted code. Narrow the grant, observe canonical Tasks
   readiness, then commit both capacity holds against the journal revision used
   to scan review backlog. A stale scan or exhausted pool refuses before probes.
5. Preflight (`preflight`): the grant; global instructions readable if the kind asks
   for `global`; both credentials; `pi --version` and its facts (`headless-controls`
   with `prompt` and `abort`, `usage-reported` with `tokens` and `cost`); each local
   role's endpoint against its qualification; a `true` probe in a user scope.
6. Eligibility (`eligibility`): the project is in policy; its AGENTS.md does not opt
   into flows and it is in no active flows trial; its justfile has a `gate` recipe whose
   dry run succeeds without naming `host-budget` (a change kind only); the task is in
   `tasks ready` for process `direct`, size `xs`, complexity up to `mid`; `--base`
   resolves.
7. For a change kind, resolve the start commit and review base, and prove the
   destination fresh (`admission-freshness`): the default branch is unchanged or
   advanced only by commits to the tracker data in the repository, and the uncommitted
   state is unchanged. For a document kind, freeze the request's records into
   `input.json` (`input`) and check that both prompts fit
   ([proposals](proposals.md#frozen-input)).
8. Recheck: retry and request unchanged, the task still ready, policy and kind
   unchanged, no open `halt` task in the project, task and (for a change) destination
   unchanged. Qualify the exact native writer and verify its executable, the checkout and the live
   reservation immediately before consumption. Then consume the retry grant on the predecessor's record (`retry-consumed`).

For a named review route Band verifies the pinned recipe, executable and payload,
qualification, and any read extension. Native included review checks the same
isolated configuration for version and sign-in. Admission requires a matching
account and a pinned paid-overflow control covering the granted wall time,
cleanup tail and pending requests. A supervised card alone refuses ordinary
admission. Output from the auth command stays outside the attempt record. Band
records the matched route and sanitized funding status and rechecks the pins
and validity around the claim.

Use `band run <task-id> --review-route <name>` to select one policy alias.
The worker uses its existing Pi grant. Explicit review routes use the same
captured tree, rubric, checks and review parser on Pi and Claude Code. Band
saves `review-request.md` and `review-snapshot.json` in the attempt directory.
It checks the full-tree disclosure grant before claim, prepares the snapshot
under trusted storage and checks the sealed root before launch. A single
deadline covers final verification and the review, with a cleanup tail of
at least one second. Band rechecks the source claim and policy after the
last native observation and refuses if a known login expiry has passed.
For explicit Pi, the install directory is sealed before version observation.
Band checks all staged files after final claim and policy checks and before
recording `review-submit-intent`. A refusal at that point consumes zero
possible sessions. The launcher rechecks the stage, cancellation and the
deadline before registering a review scope. A refusal there records no
review scope, and an existing durable intent still accounts for one
potentially consumed session.
Explicit Pi review requires a single successful settlement through the end
of native output. Recovery uses the confirmed native identity and
recorded outcome of the matching review scope when the log contains them.
A qualified route can still refuse or stop without a substitute.

## Claim and worktree

1. Log `claiming` with the source preimage and reservation, then run the fenced Tasks writer as session `band:<attempt-id>`, owner `band`.
   The re-read claim must be live for that session (`claimed`). A start the tracker
   refuses, with the task not held by this attempt, logs `claim-refused`.
2. Re-read the task: own live claim, status `doing`, owner `band`, otherwise unchanged;
   no open halt; project checks, policy, kind, admission and destination still hold. A
   failure here reconciles the task as recovery does (`admission-recovered`).
   A document kind stops here: band releases the item lock and runs its worker
   ([proposals](proposals.md#worker)).
3. `workspace-intent` names `<root>/.worktrees/band-<short>` and branch
   `band/<task-id>-<short>` (`<short>`: the id's last eight characters, lower case).
   Band runs `work-link --ensure .worktrees` when on PATH, then `git worktree add` at the
   start commit and `git worktree lock` (`workspace-result`, `workspace`), and releases
   the item lock.
4. On the new tree band repeats eligibility's justfile and flows checks, runs
   `just setup` when the recipe exists, then `just gate` as the baseline (`baseline`).
   A failure, timeout or process left running ends the attempt `workspace-failed`.

## Worker session

Band notes the task (`band: attempt <id> started — kind <kind>, worker <model>,
worktree .worktrees/band-<short>`), digests the watched user files (`user-files`: git
and tasks configuration, the policy, `~/.pi/agent`) and enters `working`.

- For a change kind requesting `global`, Band declares the actual worker grant, brief
  boundaries, supported Pi capabilities and worktree facts to the registered Lore
  launcher. It verifies the live selection record, revision and configured full
  source, then writes and reads back `<attempt>/agent/AGENTS.md`. It seals the record
  in `worker-context.json` and appends `worker-context` before starting Pi. A selection
  or publication failure parks the claim and starts neither actor. The worktree and
  diagnostic evidence remain available. The project guide loads through Pi.
- `<attempt>/agent` also holds a `models.json` with only the granted provider and an
  empty `auth.json`, both read-only.
- The brief: an instruction digest, title and body as the goal, the `Done:` line as
  acceptance, worktree, branch, gate (`just gate`), the profile (`lore profile session`,
  run by the launcher `tasks resolve lore --json` locates) when the kind asks for
  `profile`, a fix retry's details, and the rules: commit on the
  branch without AI attribution; never push, merge, or create or remove worktrees; run
  only read-only `tasks` commands.
- pi runs over RPC in the worktree, in a user scope, with the granted model, thinking
  level and tools. The scope's hard timeout is the wall budget plus twice the 10 s grace.
- Before the prompt, band compares pi's selected model with the grant and, with a dollar
  ceiling, checks the pricing; a local worker's endpoint is observed again. Any mismatch
  stops pi without a prompt.
- `runtime-started` records pi's version, model, thinking level, session id and file,
  `usdEnforced`, context files and `providerConfig`. A `usage` event follows each turn.
- `runtime-ended` records the stop (`settled`, `limit:tokens`, `limit:usd`, `limit:wall`,
  `limit:output`, `usage-unavailable`, `cancelled`, or `errored`, also for a settled
  session whose scope failed), usage, `usageComplete`, exit, local `before`/`after`,
  commits, status, and the provider configuration after the session with its changes.
  `runtime-context` records the context Pi persisted in its first system message.
  The offline comparison harness also checks later section patches against the
  delivered global file and independent project guide, and reconciles the two Pi
  transcripts' input, cache and output counts against each role's terminal stats.
  An absent or mismatched receipt leaves the comparison arm unusable.

## Checks and review

This section is a change kind's; a document kind's validation, bound review and verdict
are in [proposals](proposals.md#validation).

1. Band freezes the result (and again after the checks and after the review, up to
   three times, each with its own manifest and `artifact` event): refs
   `refs/band/artifacts/<attempt>/<tree>/<role>-<object>`
   for tree, HEAD, start commit and review base, a manifest `artifact-<uuid>.json`, and
   an `artifact` event with the subject (repository, `startCommit`, `reviewBase`, `head`,
   `tree`, `patchDigest`, `dirtyDigest`, `manifestDigest`), or `artifact-unavailable`.
   `change` records diff stat, paths, head, tree, uncommitted digest and `touchesTasks`.
2. With a change, a worker not cancelled and no processes left running, band enters
   `verifying` and runs `just gate` itself (`checks`, log `logs/checks-<n>.log`), then
   recaptures (`change-after-checks`, `checks-coverage`).
3. Review (`reviewing`) needs evidence that still describes the tree: no cancel, a
   readable change the checks left untouched, checks without error, failed stop or
   leftover; and by default a settled worker and checks that exited 0 within their
   ceiling, or under `--review any-change` only checks not stopped short of it.
4. Band prepares the review packet with the subject, AGENTS.md, goal, acceptance,
   diff, check log, rubric and status. Under the verified claim it consults the
   installed `review-effort` helper for the reviewed task and granted reviewer.
   Inactive, excluded and unsupported routes use `high`. A verified local pin
   that supports only high of the two levels skips consultation. A failed lookup
   fails the review before Pi starts. The helper's tasks command allows resolve,
   no-fetch show and a claim-checked assignment note on the reviewed task.
   Band verifies the helper's PATH selects the private launcher before dispatch.
5. Pi starts under the review grant, with the selected thinking level, tools
   `read`, `grep`, `find`, `ls`, `--no-mcp --no-context-files` and the separate
   `<attempt>/review-agent` directory. Before prompting, Band checks Pi's model,
   pricing and reported effort. An assigned hosted reviewer may omit the level
   or report null. A different level stops it before prompting. Local reviewers
   must report the requested level. Band records `review-started`, `review`,
   `change-after-review` and `review-coverage` when those steps occur.
   [Review](review.md) describes the reply.

The `verdict` event has `outcome`, `reasons` and `judges` (`checks (observed, band)`,
`review (inferred, <model>)`; checks stopped by a cancel judge nothing). An unreadable
change is `not-passed`. No change in the tree is `incomplete`, unless a session's
provider configuration changed or a local observation after a session failed, which
make it `not-passed`. Otherwise it is `passed` only when checks and a parsed review ran
and no reason arose: `tasks-breach` (the change touches `tasks/`), checks changed the
tree, stale review coverage, processes left running, cancelled, a worker stop other
than settled, checks failed or reached their ceiling, a failed review or one reporting
P1/P2 findings or unverified items, a `models.json` or `auth.json` change, a failed
local observation after a session.

## Park and report

Before each source write, Band checks the attempt log and reads the current claim
without fetching documents. A failed check records the first prevented write and
stops source reporting. A valid observation of a missing, non-live or foreign claim
records `cause: "claim-lost"`. An unreadable claim records the diagnostic alone.
Band sweeps its units, leaves the local report unfinished and exits 4 without an
`ended` event.

Band enters `reporting`, writes `attempt-report.md` marked unfinished, then a note and
a park waiting on `user`, each logged `reported` once it lands or `write-failed`. When
`tasks help park` advertises inline decision flags, a `review` park opens an inline
`question` decision (origin `band`, text the next step, deterministic UUIDv4 per attempt
park for idempotent retry) and confirms its linked `decision_id` alongside session
`band:<id>`, next step, reason and released claim; on older trackers without those flags
Band omits them. Band then stops the attempt's units, rewrites the report (next action
first, then the resolution observed at admission) and logs `ended`.

| Path | Note | Park reason |
| --- | --- | --- |
| verdict reached | `band: attempt <id> — verdict <outcome> (worker <w>, reviewer <r>); report attempt:<id>` | `review` |
| workspace failed | `band: attempt <id> — workspace failed at <step>: <detail>` | `environment` |
| cancelled before the worker | `band: attempt <id> — cancelled during <step>` | `session` |

The next step names branch and worktree and points to `band resolve inspect`;
merging, closing and retrying are the person's; a document's names its proposal
([handoff](proposals.md#handoff)). An attempt that ends before naming a workspace, or
for a document kind before recording a proposal, logs `terminal-subject` after
`ended`: a `no-artifact` subject holding the SHA-256 of the record through that `ended`
event. A refusal or a cancel before the claim writes nothing to the source.

## Recovery and locks

Recovery includes ended attempts whose journal reservations still hold capacity.
The order is item lock, attempt lock, then a bounded journal transition.
Inspection and stopping processes take place outside the journal lock. SIGINT
and SIGTERM stop new launch decisions and record cancellation for the exact
generation. Recovery reconciles the admitted generation without resubmission.

Band's direct Tasks child retains the item lock through the record write and
synchronous commit. A committed receipt identifies the exact authored bytes.
If a writer dies while Git can still publish, or the receipt is lost, inspect
the bound record, its Git history, session and attempt log. Recovery can release
confirmed local execution independently while source uncertainty keeps the
review hold. An expired claim or an empty unit list alone cannot release it.

Locks are exclusive `flock`s on this host; they do not serialize hosts.

- The item lock, `$XDG_STATE_HOME/band/item-locks/<sha256>.lock` for the task, is held
  by `band run` until workspace creation finishes (a document kind: until its claim is
  verified) and by recovery; held, `band run` refuses `item-locked`.
- The attempt lock, `<attempt>/lock`, is taken before `created` and held by the runner
  throughout. The item lock always comes first; recovery takes several attempt locks
  in sorted id order.

`band recover`, and `band run` for its own task, treat each attempt with events but no
`ended` as unfinished — except an unexpired, uncancelled `document-revision/1` attempt
whose round-1 clarification is parked on the user in Tasks and published in Relay, which
is skipped as `waiting` and left intact for `band resume` or `band cancel` — and for each:

1. take its item and attempt locks (and a retry predecessor's) without waiting; a held
   item or attempt lock is `skipped: locked`, a held predecessor lock an `error` to retry
   later. An attempt already ended under the lock is `skipped: already-ended`. An
   externally registered attempt is left to an identical `band resolve record` replay;
2. drop a torn last line (`torn-tail-dropped`), log `recovery-started` (`foundIn`,
   `runner`) and stop every `band-<id>-*` unit; a failure leaves it `recovering`;
3. check retry consumption; publish pending resolution intents or report why not; log
   `workspace-observation` (ownership `unknown`) for an intent with no `workspace`;
4. reconcile the task (below), reading it before each write;
5. append a `Recovery` section to the report (or write one), log `ended`
   (`interrupted`, or `report-failed` after a failed source write), and
   `terminal-subject` when the record proves no workspace was reached, or for a
   document kind no proposal was recorded ([recovery](proposals.md#recovery)).

For historical attempts without a reservation or a fenced claim intent, recovery uses the following cases.
For supervised claims, a missing or contradictory publication receipt keeps the source outcome unknown.

| Case | The task shows | Recovery writes |
| --- | --- | --- |
| 1 | parked by this attempt, claim released | nothing (a missing `reported` park is logged as reconciled) |
| 2 | still claimed by this attempt | the verdict note, or `band: attempt <id> interrupted while <state>; …`, if absent; then a park (`review` with a verdict, else `session`) |
| 3 | `doing`, owner `band`, no claim or park, no foreign or `effort:` note in or after the second of `claiming` | as case 2 |
| 4 | a durable `claim-lost` event, or anything outside cases 1–3 | nothing: the person decides |

A durable claim-loss observation takes precedence over cases 1–3, including when
the observed foreign claim has disappeared. An unreadable claim leaves ordinary
case selection in place. In case 3, assignment note text and author fields cannot
establish which attempt wrote the note.

## Environment

Each child gets an allowlisted environment, never the inherited one. It is a starting
state with speed bumps ([limits](policy.md#limits)), not a boundary.

- Band's calls (`tasks`, `git`, `lore`): `HOME`, `USER`, `LOGNAME`, `LANG`,
  `LANGUAGE`, `LC_*` (`ALL`, `CTYPE`, `MESSAGES`), `TZ`, `TERM`, the four `XDG_*_HOME`,
  `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `PATH`; claim, note and park calls add
  `TASKS_SESSION=band:<id>`, `TASKS_SESSION_PID` (band's pid), `TASKS_OWNER=band`.
- The work environment (`just` queries, setup, baseline, checks, worker, reviewer):
  the same list without `PATH` or claim identity, plus `PI_INSTALL_ROOT` and the
  project's `project_env`; `PATH` led by a `tasks` shim that runs only read-only
  subcommands and exits 3 on the rest; `GIT_CONFIG_*` setting `core.sshCommand=false`
  and an empty `credential.helper`; `GH_CONFIG_DIR` an empty directory in the attempt.
  A session adds its role's key, `PI_CODING_AGENT_DIR` and, when local, `PI_OFFLINE=1`.
- Every scope is `systemd-run --user --scope`, unit `band-<id>-<role>-<n>` (`probe`,
  `setup`, `baseline`, `worker`, `checks`, `review`), with `XDG_RUNTIME_DIR` and
  `DBUS_SESSION_BUS_ADDRESS` removed inside it.

## Attempt record

Each attempt keeps `$XDG_STATE_HOME/band/attempts/<id>/`, whose append-only
`events.jsonl` is the authoritative record of the steps above. The
[attempt record](attempt-record.md) lists every event and field, the states and end
reasons with `band run`'s exit codes, the artifact manifest, and the provider
configuration and local endpoint snapshots.

## Failures

A refusal before the claim exits 2 with `detail` naming the check and writes nothing
to the source. Once the attempt exists, band stops its units and ends it
`refused-at-start`; `option-unsupported`, `admission`, `item-locked`,
`request-input-unreadable`, `task-version`, `preparation` and `retry-consumed` refuse before it exists and leave
no record.

| Stage | Checks |
| --- | --- |
| Admission | `option-unsupported`, `item-locked`, `request-input-unreadable`, `task-version`, `preparation` (task, policy or kind unreadable), `retry-consumed`, `retry-constraints-changed`, `source-changed`, `retry-selection-required`, `retry-selection-unknown`, `review-capacity`, `review-capacity-unknown`, `unfinished-attempt`, `attempt-locked`, `destination-unavailable`, `destination-changed`, and the other issues in [attempt resolution](attempt-resolution.md) |
| Grant | `project-not-eligible`, `kind-not-granted`, `model-not-granted`, `document-route-not-local`, `tools-not-granted`, `budget-not-granted`, `no-reviewer-of-another-family`, `retry-kind-unavailable`, `retry-kind-changed`, `retry-tools-changed` |
| Preflight | `global-instructions`, `credential`, `pi-version`, `capability-fact`, the five `local-*` checks, `scope-probe` |
| Eligibility and bases | `uses-flows`, `in-flows-trial`, `no-gate-recipe`, `gate-dry-run-failed`, `gate-starts-own-scope`, `not-ready`, `base-unresolved`, `base-not-on-default-branch`, `base-ancestry-failed`, and for a retry `retry-base-invalid`, `retry-base-mismatch`, `fix-predecessor-invalid`, `fix-base-mismatch`, `fix-tree-mismatch` |
| Document freeze | `curation-input-missing`, `curation-input-invalid`, `curation-input-unreadable`, `curation-input-changed`, `curation-input-too-large`, `worker-prompt-too-large`, `review-prompt-too-large` ([proposals](proposals.md#failures)) |
| Before the claim | `not-ready` (no longer ready, or an open halt), `policy-changed`, `source-unavailable`, `claim` |

Interruption: a killed `band run` leaves its attempt unfinished; no session resumes.
The next `band recover`, or `band run` of that task, ends it `interrupted`.
An ownership check that fails after start, an unfinished pre-note ownership
check after a helper timeout, or a failed source write records `write-failed`
and leaves the attempt unfinished with exit 4. Recovery ends it `report-failed`.
Other admission changes can reconcile immediately with `interrupted` and exit 2.
A failed unit stop records `cleanup-failed` and leaves the attempt to recovery.

Incomplete and invalid verdicts: `incomplete` means the worker left no change (for a
document kind, no `band-proposal` block).
Evidence that no longer describes the tree, or usage priced by changed configuration,
gives `not-passed` with the reason ([checks and review](#checks-and-review)).

Known gaps: locks and review capacity are per host; the user-file digests and the
`tasks/` check detect after the fact; the provider configuration check watches two
files, not the agent directory or other files pi reads, so it catches mistakes, not a
worker hiding a change.


### Offline Claude card attempt storage

The [offline review card](review.md#offline-claude-qualification-card) keeps
attempt records under the disposable card, outside the normal attempts store.
The card journal owns shared reservations and cleanup. A crash or failure
can consume a reservation without a passing review. A timeout, `limit:turns`
or `limit:output` is a stopped fixture review. The card cannot supply an
ordinary review route or a source verdict.
