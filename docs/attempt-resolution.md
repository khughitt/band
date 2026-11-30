# Attempt resolution

Type: protocol; document types 1. This covers what follows an ended attempt: who owns
each fact, the `band resolve` commands, how a decision is checked and published, the
`register-external-fix` and `capture-artifact` operations, how retry, integration and
review capacity are judged, retention and restoration, and the failures; the protocol
is currently unversioned. Participants: the person, the recorder relaying them, band,
the tasks tracker (the source), git and this host's attempt store.
[Resolution records](resolution-records.md) is the data model of the decisions,
inputs, source notes and report named here; [attempts](attempts.md) covers the run
that consumes a retry grant; the [attempt record](attempt-record.md) the events;
[policy](policy.md) the grant a retry replays and the review cap; [sweep](sweep.md)
the same facts per task.

## Ownership and authority

Execution ending, judgment, retry permission, integration and completion are separate
facts; a `passed` verdict establishes none of the others.

| Fact | Authoritative record |
| --- | --- |
| Execution, checks, review, verdict, ending | the attempt's `events.jsonl` and its retained artifact evidence |
| Judgment, defer, acknowledgment, supersession, reconciliation, lost evidence | a typed source note and its verified attachment |
| Retry grant, revocation, consumption | the predecessor's `events.jsonl`; the source note is only an index |
| Integration | a fresh Git read of immutable objects, plus source-owned mappings where required |
| Completion | the task's status; band never closes it |

`actor`, `recorder` and `authorityRef` describe a supervised instruction. Band does not
authenticate the person or check delegation: an agent recorder relaying a person is not
that person. Recording grants no merge, push, close, delete or model run, and a retry
grant permits only one attempt, which still passes every admission check.

## Supervised development decline

For [offline development](attempts.md#supervised-offline-development),
run `band development inspect <attempt-id>`. Band verifies the attempt’s
clean terminal handoff and reconstructs the candidate from the two
protected bundles. The JSON result names the candidate receipt digest
alongside the exact tip.

Run `band development decline <attempt-id> --candidate-sha256 <digest>`
to record one local judgment. Band takes the attempt lock, rechecks
eligibility and the exact digest, then appends a decline bound to the
run and candidate receipt. Repeating the same decline returns the
recorded judgment. A different digest refuses. Inspect continues to
report the historical judgment if evidence later becomes unavailable.
A decline suppresses eligibility and keeps the clean disposition and
its evidence available for inspection. The attempt record owns this
judgment. Source refs, integration and work-item completion remain
under the source’s authority.

## Commands

```sh
band resolve inspect <task-id> [--action <kind>]
band resolve reconcile <task-id> [--action <kind>]
band resolve record <file> [--action <kind>]
band resolve repair <task-id> [--action <kind>]
```

Each prints one indented JSON object on stdout. `--action` names the kind whose
request for this task becomes the current request (`code-xs`, `curation-proposal` or
`curation-revision`);
without it the current request is unbound. `authorize-retry`, `continue-after-integration` and both
observation operations need it.

- `inspect` reads the source, the attempt store and Git and prints the
  [report](resolution-records.md#report). A history of document attempts only, each
  well read, with no decision naming a Git subject, reads no Git: every subject's
  integration is `not-applicable` and no branch inventory, default branch, fix lineage
  or integration is read. It takes no lock, writes nothing, fetches no
  external document and runs no project or model command. `reconcile` is the same read
  with the same output; it records nothing. The review cap comes from the policy file,
  or is null when there is none.
- `record` reads one regular file (not a symlink, stdin or URL) of at most 1 MiB of
  UTF-8 JSON. An object with an `operation` field is an
  [observation input](resolution-records.md#observation-inputs); any other is a
  [decision](resolution-records.md#decision-schema). It prints the decision reference
  `{attempt, id, digest}`, or `{attempt, subject}` for an observation.
- `repair` publishes every publication intent in the task's attempt logs that lacks
  its receipt, through the same path as `record`, and prints `{references}`. It reopens
  no execution and invents no ending; a failure adds a `nextActions` line.

`record` and `repair` take the item lock, then, in sorted order and without waiting,
the lock of every involved attempt: the subject's, a supersession's replacement, a
mapping's landing subject, comparison subjects, and every attempt of the task for a
continuation, a retraction or a grant naming a continuation. They refuse if that set
changed meanwhile. An observation takes the item lock, then, in sorted order and
without waiting, the locks of its subject's attempt and, when resuming a registration, of
its attempt; a new registration's attempt is locked as it is created, and a new
registration whose fresh id would not sort after its subject's attempt refuses
`registration-lock-order-refused`. Locks hold on this host only
([recovery and locks](attempts.md#recovery-and-locks)).

## Recording decisions

`record` requires that the current read has no issue except `publication-incomplete`
(`accept`, `map-integration` and `retract-reconciliation` may also face
`integration-reconciliation-required`, which they can close). Except for
`evidence-unavailable`, which needs only non-empty lists and a readable source:

- the subject's retained evidence verifies and its attempt has ended;
- `request` is the current request for `authorize-retry` and
  `continue-after-integration`, the grant's for `revoke-retry`, the retracted
  decision's for `retract-reconciliation`, and otherwise the attempt's own request
  (`{id: null, reason: "historical request unavailable"}` when it has none);
- adding it leaves no conflict: two payloads under one id, a correction of a missing
  or other-subject or other-family decision, competing corrections, or a cycle.
  Corrections append a new id with `replaces`; nothing is rewritten.

By action:

- `accept`, `request-changes`: each disposition names a ref of the subject once;
  `fixed` needs evidence; `waived` needs evidence containing the decision's
  `authorityRef`, a documentary check, not consent. Acceptance disposes every P1, P2
  and unverified item and defers only P3 ([review](review.md#severity-levels)). A
  subject without a bound review has no refs; band invents none. Findings, verdict and
  scores stay unchanged.
- `supersede`: the replacement is ended with verified evidence. A running or integrated
  loser (unless integrated through that replacement's fix), another source, a second
  supersession of one loser, or a cycle refuses. It binds the replacement's exact
  subject and does not accept it.
- `authorize-retry`: bases resolve as [retry](#retry-integration-and-capacity)
  describes; comparison subjects verify; a `fix` grant's predecessor equals its subject
  and names real refs; a `continuationId` validates.
- `revoke-retry`: `grant` names a recorded grant of the same subject in the
  predecessor's log (`retry-evidence-unavailable` otherwise).
- `not-integrated`: its proof holds now ([integration](#retry-integration-and-capacity)).
- `map-integration`: the landing subject verifies and, with the mapping added, the
  observation is `confirmed-mapping` without issues.
- `retract-reconciliation`: names an active same-subject `map-integration`,
  `not-integrated` or `continue-after-integration`, or restores lost evidence
  ([retention](#retention)).

A document subject ([proposals](proposals.md#judgments)) takes `accept`,
`request-changes`, `defer`, `evidence-unavailable` and its retraction; an attempt of a
document kind that left no document takes `acknowledge-no-artifact`. Decisions that
assume Git or another attempt of the same request refuse: `supersede` with a document on
either side, `not-integrated` of a document, `map-integration` with a document as subject
or landing subject and `continue-after-integration` with a document in its history at
parse (`decision-invalid`), and `authorize-retry` on any attempt of a document kind with
`retry-unsupported`, before its other checks.

Publication. The same id already holding the identical payload replays before any
other check; a different payload under that id refuses. Otherwise
`expectedDecisionIds` must equal the active source set, and `replaces` must be active.
With the subject's attempt directory present, band appends `resolution-intent`,
attaches the payload, checks again, writes the [typed note](resolution-records.md#source-notes),
rereads it and appends `resolution-published`; the source note is the commit point.
A retry decision needs the predecessor's log: band appends `retry-authorized` or
`retry-revoked`, writes the `retry` note, rereads it and appends `retry-published`; a
grant without that receipt is unusable. Recovery publishes pending intents of the
attempts it recovers ([recovery](attempts.md#recovery-and-locks)), and valid resolution
notes never count as foreign notes there.

## External fixes

Neither observation applies to an attempt of a document kind: `register-external-fix`
naming one as its subject's attempt, and `capture-artifact` naming one, refuse
`observation-unsupported` before any attempt lock or write.

`register-external-fix` records a fix made outside band, by a person or another tool,
as a new attempt. It launches nothing, claims nothing, and produces no verdict and no
retry consumption. It requires the current request (non-null, equal to the input's),
current expectations, no claim on the task, an ended predecessor with verified
evidence, real finding refs, the predecessor's head tree equal to its `tree`, and a
`workspace` at the top of a checkout of the same repository whose `HEAD` descends from
that head. It refuses a workspace that resolves to the recorded path of an attempt that
is unfinished or whose workspace creation is unconfirmed, or when such a path cannot be
resolved. These path checks do not lock against a concurrent rename.

Order, each step durable before the next: a new attempt's `created` with
`origin: "external"`; an `artifact` captured from the workspace, starting at the
predecessor's `head` with its `reviewBase`; the proof attachment and its verification;
expectations, request and claim checked again; the `registration` note, confirmed by
rereading; `reported` (`origin: "external"`); `attempt-report.md`; and `ended`
`external-registered`. The proof verifies on any host without the local store
([observation inputs](resolution-records.md#observation-inputs)), which still grants no
execution authority there.

An interrupted registration resumes only by `record` with the identical input, which
adds just the missing steps; a changed input under that id, `workspace` spelling
included, conflicts. `band recover` reports it as `external-registration-incomplete`
and changes nothing. A replay after `ended` returns the committed subject. The new
attempt is touched, counts toward review until judged, and its lineage supports
`included-via-fix`.

## Artifact capture

`capture-artifact` freezes a new Git subject from a workspace for an ended attempt of
the task, for example one whose capture failed or whose output was committed later. It
shares registration's request, expectation, claim, workspace and repository checks.
`startCommit` and `reviewBase` must equal whatever the attempt recorded (its subject,
its `workspace` event, its `created` event). Every call, a replay included, then checks
that both are commits, that `reviewBase` is an ancestor of `startCommit`, and that
`startCommit` is an ancestor of the workspace's `HEAD` (`capture-base-mismatch`; an
unreadable ancestry is `frozen-evidence-unavailable`).

Band captures as `band run` does (an `artifact` event, a new manifest, retained refs),
verifies the result and appends `artifact-captured`; a capture failure is
`artifact-unavailable`. Capture is local only: it writes no source note and no
attachment. Replaying an operation id already captured on that attempt, after those
checks pass, returns its subject; a different input under it conflicts. The new subject becomes the
attempt's current subject: pending, with no review, acceptance or fix lineage of its
own. Decisions on the earlier subject stay with it and raise `judgment-stale`.

## Retry, integration and capacity

Inspection includes the host-local journal revision, reservation and cancellation
references, claim publication, retry consumption, outstanding dimensions and
their settlement evidence. Source judgments determine review backlog. A
provisional hold and the same attempt in backlog occupy a single review slot.
A later source correction can put the pool over cap and prevent a fresh start.

Every attempt of the task counts, whatever its request: resetting the task or editing
its body hides nothing. A touched history needs a confirmed, unrevoked, unconsumed
`authorize-retry` bound to the current request, its constraints and current policy; an
untouched refusal needs none. A `fresh` grant starts and reviews from one commit on the
default branch. A `fix` grant starts at the clean predecessor's `head` and inherits its
`reviewBase`, so checks, review and acceptance cover the whole deliverable. `band run
--retry` replays the constraints: an explicit flag that differs refuses, and current
policy may narrow or refuse but never widen ([grants](policy.md#grants)). Consumption
appends `retry-consumed` to the predecessor after admission and before the claim
([preflight](attempts.md#preflight)); it is never undone, and a refusal before it
leaves the grant unused.

Every attempt must be ended with settled workspace effects, and each touched one needs
verified evidence and a known integration state. A Git subject that is `not-observed`
needs exactly one active `not-integrated` whose proof holds: it names the default
branch, the current observation is `not-observed`, and that branch is checked out
cleanly at the asserted commit or has since advanced only by linear commits that touch
nothing but the tracker's `tasks/` directory inside the code repository. Every
unsuperseded candidate whose `touched` is true or `"unknown"` and whose judgment is
pending or conflicting must appear in the grant's `comparisonSubjects`, and each one
listed must still be such a candidate. Positive integration
needs a `continue-after-integration` that names a new request and the
`observationDigest` of every positively integrated subject and credited fix, and a
grant carrying its `continuationId`. A revert leaves reachability, so the landing stays
integrated; neither an observation nor a revert grants a retry.

Integration is read against the default branch's tip ([states](resolution-records.md#observations)).
A mapping verifies when its destination names that ref with a commit the tip
reaches, `before` is an ancestor of `after` and `after` of that commit, its distinct
landing commits are introduced between `before` and `after`, `landingSubject` is a clean
changed subject whose `head` is `after`, and, when its tree differs or the subject was
dirty, `landingAcceptanceId` names that landing's own `accept`. Squash, rebase and
cherry-pick landings, and fix credit across a non-merge landing, need such a mapping.

| Attempt | Counts toward review capacity |
| --- | --- |
| untouched | no |
| touched and unfinished | yes, whatever its judgment or the task's status |
| ended, pending, deferred or conflicting | yes |
| ended, `request-changes`, `acknowledged` or validly superseded | no |
| ended, `accepted`, task open, integration not positive | yes (`accepted-awaiting-integration`); an accepted document stays here, with integration `not-applicable`, until its request task closes |
| ended, `accepted`, positively integrated or task `done` or `dropped` | no |
| touched `"unknown"` | uncertain: the count is a lower bound |

The count covers every task in this host's store, each attempt once
([review capacity](policy.md#review-capacity)). Admission refuses `review-capacity` when
`headroom` is below 1 and `review-capacity-unknown` on a lower bound. Rejection can free
a slot while the same task still needs `not-integrated` before a retry. Free capacity
grants nothing.

## Retention

Band deletes no artifact evidence, branch or worktree and has no cleanup command;
rejection, supersession, integration and closure release nothing. A Git subject's
evidence is its [manifest](attempt-record.md#artifact-manifest) in the attempt directory
and the refs `refs/band/artifacts/<attempt>/<tree>/{tree,head,start,review}-<object>`
in the project's repository. Every read verifies them again: the manifest named by the
`artifact` event's basename only, an owned regular file, canonical bytes and digest,
non-symbolic refs on objects of the right type, and recomputed paths, patch and dirty
digests. Within one resolution read, frozen-evidence and integration checks reuse
successful object-type and commit-tree lookups by full object ID in the source
repository's storage format. Each resolution read starts fresh, and ref and
worktree checks run at each validation point. A `no-artifact` subject verifies its
`terminal-subject` event and log prefix. A document subject's evidence is its
`artifact` event and the two sealed files `input.json` and `proposal.json` in the
attempt directory, read again as owned regular files against both digests and the
proposal's envelope ([proposals](proposals.md#document-and-subject)).
`attempt-report.md` keeps the resolution observed at admission
([park and report](attempts.md#park-and-report)); resolution never rewrites a report,
review, verdict or score.

Source decisions stay readable when the host copy is gone, but a missing local log
leaves retry consumption unknown, never unused. `evidence-unavailable` records the
loss on a readable source, with an unknown subject if needed; it is not an outcome, an
acceptance or a reset, and it blocks retrying past that attempt. A `retract-reconciliation`
naming that active decision restores it only while every `missing` entry proves,
`affectedOperations` stay within `resolution`, `retry` and `admission`, current
evidence is complete, workspace effects are settled, and every grant is confirmed with
exact consumption bindings:

| `missing` entry | Proof |
| --- | --- |
| `execution-log:<attempt>:<bytes>:<sha256>` | that prefix of the attempt's current log, ending on a newline, and the whole log parses unchanged |
| `artifact:<manifestDigest>` | the retraction's Git subject, verified |
| `document:<digest>` | the retraction's document subject, with that `digest` |
| `retry-consumption:<grant-id>:<digest>` | the attempt's grant, consumed by an ended replacement whose `created.retry`, source and non-null request match |

For an unknown-subject loss, the retraction binds a recovered subject of that attempt
and needs an `execution-log` entry; a loss may first be corrected to typed entries with
the same unknown subject. Each read verifies the restoration again.

## Failures

`inspect` and `reconcile` exit 0 on a complete read; 1 when the report holds any issue
(except `accepted-awaiting-integration`, and `note-history-unknown` with no attempts)
or the store is unreadable; 2 for bad arguments. An accepted, unintegrated attempt
exits 0 with its slot still held. `record` and `repair` exit 0 on a commit or exact
replay; 1 when evidence or I/O is unavailable (a missing, unreadable or symbolic-link
record file, `source-unavailable`,
`attempt-store-unreadable`, `request-input-unreadable`, `attempt-evidence-unavailable`,
`artifact-unavailable`, `frozen-evidence-unavailable`, `retry-evidence-unavailable`,
`comparison-evidence-unavailable`, `integration-unavailable`,
`external-observation-unavailable`, `registration-source-evidence-unavailable`,
`registration-note-unconfirmed`, `publication-incomplete`, `resolution-write-unavailable`,
`publication-repair-unavailable`, `resolve-input-unavailable`); and 2 otherwise. A
failure prints `{issues: [{check, attempt}]}`; `attempt` is null when no canonical
attempt applies, and argument and input failures and `publication-repair-unavailable`
print only `check`. An unreadable policy, or a tasks that
rejects `--no-fetch`, prints `band: <message>` on stderr and exits 1.

| Stage | Checks |
| --- | --- |
| Arguments and input | `resolve-input-invalid` (command, target, URL, non-regular file, size, UTF-8, JSON), `resolve-source-invalid`, `decision-invalid`, `observation-input-invalid`, `workspace-locator-invalid`, `source-unsupported` |
| Locks | `item-locked`, `attempt-locked`, `historical-lock-set-changed`, `registration-lock-order-refused` |
| Publication | `resolution-invalid` (stale expectations, inactive `replaces`, id collisions, unverified notes), `decision-conflict`, `publication-intent-conflict`, `publication-intent-invalid`, `publication-invalid`, `publication-unconfirmed`, `retry-publication-unconfirmed` |
| Recording | `unfinished-attempt`, `request-mismatch`, `retry-request-unbound`, `disposition-invalid`, `disposition-incomplete`, `disposition-evidence-required`, `waiver-authority-required`, `review-evidence-invalid`, `retry-unsupported`, `supersession-invalid`, `fix-lineage-invalid`, `fix-evidence-invalid`, `continuation-invalid`, `reconciliation-invalid`, `unavailable-boundary-incomplete`, `restoration-unverified`, `integration-mapping-invalid`, `no-integration-invalid`, `reconciliation-stale`, and the retry [base checks](attempts.md#failures) |
| Observations | `observation-unsupported`, `registration-operation-conflict`, `capture-operation-conflict`, `source-expectations-stale`, `source-changed`, `workspace-ownership-uncertain`, `workspace-repository-mismatch`, `fix-tree-mismatch`, `fix-base-mismatch`, `capture-base-mismatch` |
| Read issues | `source-changed`, `stray-attempt-branch`, `subject-unavailable`, `subject-invalid`, `subject-conflict`, `subject-source-mismatch`, `judgment-conflict`, `judgment-stale`, `attempt-evidence-torn`, `attempt-source-unknown`, `evidence-unavailable`, `review-evidence-invalid`, `checks-evidence-invalid`, `retry-evidence-invalid`, `note-history-unknown` |
| Retry admission | `unfinished-attempt`, `workspace-effects-unknown`, `attempt-effects-unknown`, `frozen-evidence-unavailable`, `integration-unavailable`, `no-integration-required`, `retry-request-unbound`, `review-capacity`, `review-capacity-unknown`, `retry-authorization-required`, `prior-request-unresolved`, `integration-observed` |
| Retry admission, per grant | `retry-action-invalid`, `retry-binding-mismatch`, `retry-request-changed`, `retry-constraints-unavailable`, `retry-constraints-changed`, the policy's retry checks, `retry-publication-unconfirmed`, `retry-consumed`, `retry-revoked`, `prior-request-unresolved`, `retry-comparison-stale`, `integration-observed`, `continuation-invalid` |
| Retry selection | `retry-selection-required`, `retry-selection-unknown` |

Known gaps: locks and the review count are this host's, so other hosts' attempts are
seen only through the source; authority is asserted, not authenticated; `external`
subjects can be neither verified nor integrated; the inline `decision` carrier is never
used; `capture-artifact` also replaces an attempt's existing subject.
