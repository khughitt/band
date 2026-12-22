# Sweep

Type: protocol, data model; document types 1. This covers `band sweep`: the opt-in,
what it reads, each opted-in task's decision and reasons, the request identity, the
review count, and the report and exit status, all currently unversioned. Participants:
the person, band, the tasks tracker, git and this host's attempt store. The sweep
starts nothing, writes nothing, and runs no project code or document provider; a
`candidate` is not an admission, since `band run` repeats every check ([attempts](attempts.md)).
[Attempt resolution](attempt-resolution.md) owns the retry, integration and capacity
facts reported here; [policy](policy.md) owns the policy and kinds.

## Opt-in

A task opts into a kind by carrying the tag `band-<kind>` (`band-code-xs` for
`kinds/code-xs.toml`, `band-curation-proposal` and `band-curation-revision` for the
document kinds [proposals](proposals.md) describes). The tag selects work and grants nothing.
`band sweep [--policy <path>] [--project <prefix>]...` covers kinds that declare
`source = "tasks"`. It scans each selected project once, defaulting to all projects
in the policy. A task tagged for two kinds gets a decision for each.
Use `--policy` to read a trial policy with the current tasks registry.
Relative paths resolve from the caller's working directory.

## What the sweep reads

In order, each command in band's allowlisted environment ([environment](attempts.md#environment)):

1. The flows project's root (`tasks projects`), for its `evals/trials`; none when
   flows is not registered.
2. The policy, as `band run` loads it, and every kind file; then the admission journal
   the policy configures, without a lock. It is read again after step 7, and a journal or
   policy that changed in between makes admission unknown (`admission-stale`).
3. This host's attempt store, every `events.jsonl` under
   `$XDG_STATE_HOME/band/attempts/`, read without its lock and never repaired.
4. The `--no-fetch` probe: `tasks show --no-fetch band-no-fetch-probe` and `tasks doc
   --no-fetch band-no-fetch-probe --spec` must each exit 1 with an `invalid_id` error.
   The sweep never falls back to a read that can run a document provider.
5. Per project: its main checkout (`tasks projects`); open tasks (`tasks list
   --project <p>`); open `halt` tasks (statuses `idea`, `todo`, `doing`, `blocked`,
   `shelved`); the project checks eligibility shares (the flows opt-in in AGENTS.md, an
   active trial under the flows project's `evals/trials`, skipped when flows is not
   registered); and per kind the ready set (`tasks ready --process <process> --size
   <size> --max-complexity mid`) and the opted-in tasks (`tasks list --tag band-<kind>`).
6. Per opted-in task: `tasks show --no-fetch <id>`; `tasks doc --no-fetch <id> --spec`
   or `--plan` for a local linked document only; and its resolution as `band resolve
   inspect` reads it, which adds `source-changed` if task or request differ between reads.
7. The resolution of every other task the store names; `git rev-parse HEAD` of the
   band checkout; `tasks --version`.

A failed read is recorded in `errors` or its project's `errors` (exit 1), with one of
these effects:

- Drops tasks from `decisions[]`: the project root (no decisions for that project) and
  `tasks list --tag band-<kind>` (none for that kind in that project). A missing task
  then means unread, not unselected: with exit 1, `decisions[]` may be incomplete.
- Adds an `unknown` reason to each affected task, so it is never a `candidate`: `tasks
  show` (`task-unreadable`), the halt list (`halt`), the ready set (`ready`), the project
  checks (`project-checks-unreadable`), a local linked document (`request-input-unreadable`).
- A failed open-task list or any failed kind-tag list sets `not_opted_in` to null. The attempts
  root or an attempt log makes `review` a lower bound, so each task with a readable
  resolution gets `review-capacity-unknown`. So does an admission journal that cannot be
  used, which also adds its own check to every decision; it is not an error in `errors`.
- A resolution with `source-unavailable`, `source-unsupported` or
  `request-input-unreadable` adds a `task <ref>` error; an opted-in task keeps its
  decision, with the issue among its reasons.

A failed `git rev-parse` or `tasks --version` only nulls its `snapshot` field; it is
not an error.

## Decisions

Each reason is `{class, check, detail}`; every reason found is listed. Readiness
reasons are reconciled with `tasks ready`, which stays the arbiter. Then any `filter`
gives `not-selected`; else any `refusal` gives `refused`; else any `unknown` gives
`unknown`; else `candidate`. `info` never affects the decision. A policy without
`dispatch.admission` adds no admission reason.

| Check | Class | When |
| --- | --- | --- |
| `task-unreadable` | unknown | `tasks show` failed; no selection, readiness or request reasons follow, and `resolution-unavailable` does |
| `status` | filter / refusal | `idea` / `doing` or `blocked` |
| `process`, `size` | filter / unknown | differs from the kind's / unset (`unassessed`) |
| `complexity` | filter / unknown | other than `low` or `mid` / unset |
| `live-claim` | refusal | a live claim, `<owner> (<session>)` |
| `parked-on-user` / `parked-on-agent` | refusal / info | a park waiting on `user` / on anyone else |
| `deferred` | refusal | a deferral not yet due |
| `dependency` | refusal / unknown | status other than `done` or `dropped` / unresolved or `moved` (not followed) |
| `halt` | refusal / unknown | another open `halt` task in the project / halts unreadable |
| `needs` | info / refusal | declared needs, with the task in `ready` / absent from it |
| `ready` | unknown | `tasks ready` unreadable; no `needs` check and no reconciliation |
| `ready-disagrees` | unknown | in `ready` despite readiness refusals, each then made `unknown` |
| `ready-omitted` | unknown | absent from `ready` with no readiness refusal |
| `request-input-external`, `request-input-unreadable` | unknown | see [Request identity](#request-identity) |
| `resolution-unavailable` | unknown | the resolution was not read, since `tasks show` failed |
| retry reasons | refusal / unknown | the issues `band run` admission raises (below) |
| `retry-authorization-required` | refusal | touched history and no eligible grant |
| `accepted-awaiting-integration`, `notes-since-last-attempt`, `note-history-unknown` | info | resolution facts |
| `uses-flows`, `in-flows-trial` | refusal | the project checks |
| `admission-execution-cap` | refusal | no supervised execution slot is left (`admission.execution.headroom` below 1) |
| `admission-item-held` | refusal | a reservation or an attended artifact review for this task still holds execution or review capacity |
| `admission-invalid` | unknown | the admission journal fails a check of its path, file safety, checksums, chain or identity |
| `admission-unavailable` | unknown | the admission journal is missing, unreadable or unparseable |
| `admission-stale` | unknown | the journal or the policy changed during the sweep |
| `admission-history` | unknown | an attempt log the journal names is missing or disagrees with it |
| `kind-not-granted` | refusal | a document kind the policy's `document_kinds` does not list |
| `project-checks-unreadable` | unknown | the project checks could not be read |

Retry reasons come from the same owner as admission's, evaluating each retry grant
against its own constraints and the current policy and kind. A common issue is
`unknown` when its check names an unavailable, unreadable, unknown, invalid, torn,
conflicting or stray input, otherwise a `refusal`. A grant's issues are prefixed
`<grant id>:`, and are `info` while some grant has none. An issue detail holding a
host path is replaced by `local evidence details omitted; inspect this attempt on its
owning host`.

## Request identity

A request is what a task asks of one kind, as canonical JSON (keys sorted at every
depth, no insignificant whitespace, absent fields omitted) of: `source` (`"tasks"`),
`ref` (task id), `action` (kind name), `title`, `body` (each line's trailing whitespace
stripped), and when linked `spec` `{ref, digest}` and `plan` `{ref, digest, step}`,
where `digest` is the SHA-256 of the body `tasks doc --no-fetch` returns. The request
id is `req-` and the SHA-256 hex of that JSON. Notes, status, claim, park, priority,
tags, ratings, process, dependencies, needs and every override stay out of it.

`title` is the task's `long_title` when it has one, else its `title`: when a title is
shortened and the old sentence kept as `long_title`, the request id does not change.
`tldr` stays out (a summary of the ask, not the ask). So does any later edit to a title
whose `long_title` is set; only editing the `long_title` itself changes the id.

A reference whose first path segment holds a colon is external and never read: the
request id is null with `request-input-external`, normal output. A local document
that cannot be read gives `request-input-unreadable` and a project error, and takes
precedence over an external one. `band run` computes the id from the same reads and records it as
`created.request.id` ([attempt record](attempt-record.md#admission-and-claim-events)).

## Review capacity

The top-level [`admission`](#report-and-exit-status) observation reports what the
admission journal holds. The review count includes distinct unsettled review holds.
A missing configuration allows browsing source candidates and reports the
configuration needed for a run. An unreadable journal or incomplete reservation
history yields unknown admission. An exhausted execution pool refuses further
supervised proposals. Sweep and resolution inspection never initialize a
namespace, repair a tail, recover a claim or release a slot.

`review` is this host's count of attempts awaiting review across every task the store
or the scanned tasks name ([review capacity](policy.md#review-capacity)):

| Field | Meaning |
| --- | --- |
| `cap` | `dispatch.review_cap`, or null when unset |
| `outstanding` | how many distinct attempts count, those with a held review reservation included |
| `attempts` | their ids, sorted |
| `uncertain` | sorted ids whose count is unknown, and attempts the store could not read |
| `lower_bound` | true when `uncertain` is non-empty, the store, an attempt log or a configured admission journal could not be used, or a resolution has `source-unavailable`, `source-unsupported`, `attempt-store-unreadable`, `source-changed`, `resolution-invalid`, `decision-invalid` or `decision-conflict` |
| `headroom` | `cap` minus `outstanding`; null without a cap or with a lower bound |

Every opted-in task with a readable resolution gets `review-capacity-unknown` (unknown)
while the count is a lower bound, and `review-capacity` (refusal) when a cap is set and
`headroom` is below 1.

## Report and exit status

stdout carries one indented JSON object:

| Field | Meaning |
| --- | --- |
| `snapshot` | `at` (ISO time), `band_commit` and `tasks_version` (null when unreadable), `policy_digest`, `attempts_root`, `kinds` (names), `projects` (prefixes swept) |
| `review` | the review count above |
| `admission` | the admission journal's state (below) |
| `projects[]` | `prefix`, `root` (empty when its lookup failed), `not_opted_in` (open tasks without an opt-in, null if the open list or any tag list failed), `errors` (strings) |
| `decisions[]` | one per opted-in task and kind (below) |
| `errors[]` | `{scope, detail}`, scope `attempts`, `attempt:<id>` or `task <ref>` |

`admission` has `status`, `nextAction` (a sentence for the person) and:

| `status` | Other fields |
| --- | --- |
| `unknown` | `check`: `admission-unconfigured`, or one of the unknown admission checks [above](#decisions) |
| `observed` | `namespace`, `sequence` and `journalDigest` (of the last journal entry), `policyDigest`; `execution` (`unit`, `cap`, `interactiveReserve`, `held`, `headroom`: the cap less the reserve and the held slots); `review` (`unit`, `cap`, `outstanding`, `headroom`, null while the count is a lower bound); `artifactReviews[]` and `reservations[]` |

Each of `artifactReviews[]`, one per [attended artifact review](artifact-review.md#attended-artifact-review-attempts),
has `key`, `attempt`, `source` (task id), `stop` (reason or null), `permit` (or null),
`executionHeld` and `reviewHeld`. Each of `reservations[]` has `ref`
([reservation](attempt-record.md#shared-values)), `source` (`kind`, `project`, `ref`),
`request` (`id`, or null with a `reason`), `retry` (grant reference or null),
`claimPublication` (`no-intent` before the claim, else `committed`, `refused` or
`unknown`), `retryConsumed` (whether the predecessor's log
records it; null without a retry or that log), `executionHeld`, `reviewHeld`, `cancel`
(the cancellation's evidence or null), `settled` (`execution` and `review`: the evidence
that released each, or null) and, on `document-revision/1`, `revision`: `deadlineMs`,
`maxLaunches`, `consumedCount`, `drainedCount`, `remainingLaunches`, `returnedLaunches`,
`allocatedTokens`, `encumberedTokens`, `returnedTokens` and `launches[]`, each `index`,
`round`, `slot`, `participant`, `unit`, `consumed`, `launchKnown`, `exitKnown` and
`usageKnown` (null until consumed), `usable`, and `tokens` (what it used, or null).

A decision has `project`, `ref`, `title` (null when unreadable), `action`, `decision`
(`candidate`, `not-selected`, `refused`, `unknown`), `reasons`, `request_id` (or null),
`not_performed` (for a candidate: `just --summary`, `just --dry-run gate`, `preflight`,
`claim`, or for a document kind `preflight`, `input freeze`, `claim`; otherwise empty), `retry` (`required`, `common` issues, `grants[]` `{id,
issues}`; null without a resolution), `observations` (integration observations), and
`attempts[]` with `id`, `subject`, `judgment`, `integration` (its state), `ended`,
`countsReview` (true, false or `"unknown"`) and `agentVerdict` (the last validated
`verdict` outcome, or null). [Observations](resolution-records.md#observations) defines the `retry`,
`observations`, `judgment` and `integration` values.

Exit 0: the sweep completed; every decision, `unknown` included, is normal output.
Exit 1: the report is printed, but `errors` or some project's `errors` is non-empty.
Exit 2: the sweep could not produce a report ([Failures](#failures)).

## Failures

- Exit 2, nothing on stdout: an unknown option; a `--project` outside the policy
  (`not in the policy's projects: <p>`); no policy file (`no policy at <path>`); a
  policy or kind the loader rejects; an unreadable kinds directory; missing Tasks
  or failed registry discovery; a rejected, timed-out or unexpected `--no-fetch` probe,
  or an unsupported flag at any read.
- Exit 1, report printed: an unreadable project root, task list, halt list, ready set,
  tag list, task, project check or local linked document; an unreadable attempts root
  or attempt log, or one without a readable `created` event; a resolution with
  `source-unavailable`, `source-unsupported`, `request-input-unreadable` or a failed
  Git destination or branch inventory read.

Known gaps: the attempt store is this host's, so attempts on other hosts are seen only
through what the source records; the count is a snapshot, not a reservation; the
`accepted-awaiting-integration` reason is informational, so use `band resolve inspect`
for the judgment and integration facts.
