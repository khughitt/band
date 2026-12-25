# Attempts

Type: protocol; document types 1. This covers one supervised attempt end to end
(`band run` from admission through claim, worktree, baseline, worker, checks and review
to the park), `band recover`, quiet-host holds, the locks, each child's environment, the
failures, and where the offline Claude card keeps its attempts.
An attempt of a document kind shares admission, claim, park and recovery but takes no
worktree, baseline or checks: [proposals](proposals.md) covers its freeze, worker,
validation, review and verdict. The protocol is currently unversioned. The
[attempt record](attempt-record.md) is the data model of what an attempt writes;
[policy and grants](policy.md) defines what an attempt may use;
[attempt resolution](attempt-resolution.md) owns judgments, retry grants and
integration after it ends; [sweep](sweep.md) reports which tasks could be
attempted next. [Offline development](development.md) and
[attended artifact review](artifact-review.md) are separate protocols; the
[quiet-host holds](#quiet-host-holds) here also apply to offline development and
[conversations](conversations.md). Participants: the person running band, band, the
tasks tracker (the source), git, the systemd user manager, Relay for launch admission,
pi as worker and reviewer, and Claude Code as the reviewer of a named review route.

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
- `band resume <attempt-id>` reconciles a `document-revision/1` clarification question, reacquires the fenced Tasks claim after a validated Relay answer, and runs round 2 ([proposals](proposals.md#revision-and-clarification), [exits](#resume-and-cancel-exits)).
- `band cancel <attempt-id>` fences cancellation in the admission journal before stopping any owned scope of a `document-revision/1` attempt, reporting `requested`, `acknowledged` and `stopped` separately ([exits](#resume-and-cancel-exits)).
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
exits 130 at once, with no JSON.

`band recover` prints one JSON line per attempt it takes up (`id`, `case`, `ended`, and
`skipped`, `retry`, `error`, `settlement` or `issues`). It exits 1 if any line has an
`error` or an issue whose `check` is `admission-held`, else 0. `admission-held` means the
attempt's reservation still holds execution or review capacity after recovery, because
Band could not confirm that its local processes ended or what it left on the source.
Inspect those effects before admitting another attempt
([recovery and locks](#recovery-and-locks)).

### Resume and cancel exits

`band resume` and `band cancel` each print one JSON object with a `status`; read it with
the exit code, since exit 0 also covers an attempt that still waits. `check` names a
refusal where there is one and `detail` explains it. An unexpected error outside the
cases below prints `band: <message>` on stderr, no JSON, and exits 1; for `band cancel`
that includes a policy it cannot load and an admission journal it cannot open.

`band resume` adds `launch` once [launch admission](#quiet-host-holds) let it start:

| `status` | Exit | When |
| --- | --- | --- |
| `held` | 7 | a quiet-host hold withheld the launch |
| `refused` | 2 | an invalid id or argument count (`invalid-input`), a launch refusal (`quiet-host`), no policy file (`policy-missing`), an attempt that is missing, malformed or not `document-revision/1` (`detail` only), a lock held elsewhere (`item-locked`, `attempt-locked`), `admission-unconfigured`, `admission-mismatch`, `kind-changed`, no question to resume (`not-waiting`), round 2 already entered (`already-resumed`), `pi-version-changed`, or a failed recheck of the policy, grant, request, question, answer or task (such as `policy-changed`, `grant-changed`, `request-changed`, `foreign-owner`, `park-mismatch`, `resume-claim-refused`) |
| `ended` | 0 | the attempt had already ended; the output repeats its recorded `ended`, `detail`, `verdict`, `selectedSubject`, `selectedRound` and `reportPath` |
| `waiting` | 0 | the question is unanswered: `questionId`, `round`, `deadlineMs`, `executionHeld`, `reviewHeld`, `cancelCommand` |
| `error` | 1 | the log has a torn tail (`attempt-evidence-torn`) or `relay` cannot be found (`question-route-unavailable`) |
| `unfinished` | 1 | Relay or the claim could not be confirmed (`relay-unavailable`, `relay-publish-uncertain`, `resume-claim-publication-unknown`), the closed question's cleanup is unconfirmed (`cleanupComplete: false`; run it again), or an unexpected error |
| `unfinished` | 4 or 5 | a write to the task failed, or stopping units failed after the park |
| `closed` | 0 | the question closed without an answer band could use, one read after the cutoff included: `ended: "completed"`, with the `reason` |
| `closed` | 130 | a signal, or a cancellation journaled earlier, closed it: `ended: "cancelled"` |
| `closed` | 4 | the question closed, but the attempt no longer holds the task (`conflict: "foreign-owner"`); the attempt ended `interrupted` and nothing was written to the task |
| `completed`, `limit`, `runtime-failed`, `cancelled` | 0; `cancelled` 130 | round 2 ran; `status` and `ended` are the [end reason](attempt-record.md#end-reasons) |
| `cancelled` | 130 | a signal arrived during launch admission; there is no `ended`, and the attempt is unchanged |

`band cancel` adds `requested`, `acknowledged` (the journal holds the cancellation) and
`stopped` (its units are stopped) to every status but `refused`:

| `status` | Exit | When |
| --- | --- | --- |
| `refused` | 2 | `invalid-input`, `policy-missing`, an attempt that is missing, malformed or not `document-revision/1` (`detail` only), `admission-unconfigured`, `admission-mismatch` |
| `ended` | 0 | the attempt had already ended; its recorded disposition, as above |
| `cancel-unconfirmed` | 1 | the journal entry could not be confirmed, so nothing was stopped |
| `cancel-fenced` | 0 | another process holds the item or attempt lock (`ownerActive: true`); the units are stopped, and that owner or recovery finishes the attempt |
| `stop-ambiguous` | 1 | the units could not be confirmed stopped |
| `cleanup-uncertain` | 1 | `relay` cannot be found, or closing the question is unconfirmed (`cleanupComplete: false`) |
| `unfinished` | 1 | reconciling the question or recovering the attempt failed, or an unexpected error |
| `unfinished` | 4 or 5 | a write to the task failed, or stopping units failed after the park |
| `closed` | 4 | the question closed, but the attempt no longer holds the task (`conflict: "foreign-owner"`); `ended: "interrupted"`, and nothing was written to the task |
| `cancelled` | 0 | an open question was closed and the task parked (`ended: "cancelled"`); with no open question, recovery finished the attempt and `ended` is the reason it wrote (`interrupted`, `report-failed`), or null when it skipped the attempt |

## Quiet-host holds

A quiet-host hold (Relay's `docs/holds.md`,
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
   Band runs Hostkit's `work-link --ensure .worktrees` when on PATH, then
   `git worktree add` at the start commit and `git worktree lock` (`workspace-result`, `workspace`), and releases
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
  only read-only `tasks` commands; never file feedback or run `trial-arm`; never launch
  another agent session; never start a process meant to outlive the command that starts
  it; never use the live desktop.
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
| Grant | `project-not-eligible`, `kind-not-granted`, `model-not-granted`, `document-route-not-local`, `tools-not-granted`, `budget-not-granted`, `no-reviewer-of-another-family`, `review-route-not-granted` (an unknown alias, no disclosure grant for the project, a model outside the kind's list, or no matching metered reviewer), `retry-kind-unavailable`, `retry-kind-changed`, `retry-tools-changed`, and for a retry of a named route `review-route-pin-changed` and `retry-constraints-changed` (the route or its budgets no longer match the retry grant). For `document-revision/1` see [proposals](proposals.md#failures) |
| Preflight | `global-instructions`, `credential`, `pi-version`, `capability-fact`, the five `local-*` checks, `scope-probe` |
| Named review route | `review-route-input-unreadable`, `review-route-input-invalid`, `review-route-pin-changed`, `review-runtime-mismatch` (the recipe, executable, payload, version, platform, model or build evidence differs from the qualified one, or the runtime could not be observed), `review-capability-missing`, `review-limit-not-enforceable`, `review-auth-mismatch`, `included-funding-unverified`, `review-allowance-exhausted` |
| Eligibility and bases | `uses-flows`, `in-flows-trial`, `no-gate-recipe`, `gate-dry-run-failed`, `gate-starts-own-scope`, `not-ready`, `base-unresolved`, `base-not-on-default-branch`, `base-ancestry-failed`, and for a retry `retry-base-invalid`, `retry-base-mismatch`, `fix-predecessor-invalid`, `fix-base-mismatch`, `fix-tree-mismatch` |
| Document freeze | `curation-input-missing`, `curation-input-invalid`, `curation-input-unreadable`, `curation-input-changed`, `curation-input-too-large`, `worker-prompt-too-large`, `review-prompt-too-large` ([proposals](proposals.md#failures)) |
| Before the claim | `not-ready` (no longer ready, or an open halt), `policy-changed`, `source-unavailable`, `claim` |

The named review route checks run in preflight and again just before the claim, where
they refuse. They run once more after the claim, where a failure reconciles the task
([claim and worktree](#claim-and-worktree)), and before the review starts, where it
fails the review. A `document-revision/1` kind has further admission and grant refusals
([proposals](proposals.md#failures)).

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
