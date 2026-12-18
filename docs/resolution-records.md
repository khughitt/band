# Resolution records

Type: data model; document types 1. This covers the records `band resolve` reads and
writes: decisions, the two observation inputs and the registration proof (each
`schema` 1, the only version accepted), the typed source-note envelope and its
carriers, and the resolve report with its observations (both currently unversioned).
[Attempt resolution](attempt-resolution.md) is the protocol that checks, publishes and
judges them; the [attempt record](attempt-record.md) holds the events and artifact
manifest named here; [review](review.md) the findings that dispositions answer;
[sweep](sweep.md) reports the same observations per task.

## Decision schema

A decision is a JSON object with exactly these fields and its action's fields.

| Field | Value |
| --- | --- |
| `schema` | `1` |
| `id` | portable identifier `[A-Za-z0-9][A-Za-z0-9_-]*`, unique across decisions, retry records and registrations |
| `at` | UTC time `YYYY-MM-DDTHH:MM:SS[.fraction]Z` |
| `source` | `{kind, project, ref}`; only `kind: "tasks"` is read or written |
| `request` | `{id: "req-<sha256>", reason: null}` or `{id: null, reason}` ([request identity](sweep.md#request-identity)) |
| `subject` | the frozen subject decided on (below) |
| `actor`, `recorder` | `{kind: "human", name}` or `{kind: "agent", harness, model, session}` (`model`, `session` nullable) |
| `authorityRef`, `reason` | non-empty strings |
| `replaces` | id of the active decision this corrects (same subject and family), or null |
| `expectedDecisionIds` | sorted, unique ids of every active source decision when written; retry records excluded |
| `action` | one of the table below |

| `action` | Field | Meaning and allowed values |
| --- | --- | --- |
| `accept`, `request-changes` | `dispositions` | list of `{findingId, outcome, evidence, reason}`, each finding ref at most once; may be empty when nothing needs disposing |
| | `findingId` | a ref from the subject's `review` event: `finding-<sha256>` of canonical `{subject, index, finding}` or `unverified-<sha256>` of `{subject, index, unverified}` |
| | `outcome` | `fixed` (addressed; `evidence` must be non-empty), `deferred` (left open; on `accept` only for P3), `waived` (set aside by the source; `evidence` must contain the decision's `authorityRef`) |
| | `evidence`, `reason` | portable strings supporting the outcome; why this outcome was chosen |
| `defer` | none | judgment stays pending |
| `acknowledge-no-artifact` | none | the subject must be `no-artifact`; it settles the review slot and grants no retry |
| `supersede` | `replacement` | the exact current subject of another ended attempt of the same task with verified evidence; it is the candidate to consider instead, not an acceptance |
| `not-integrated` | `destination` | `{repository, ref, commit}`: the project, `refs/heads/<default branch>`, and the commit the source owner examined, which must equal the current tip with the checkout clean there, or an ancestor that only tracker commits followed |
| | `sourceState` | the task's state as the source owner examined it; non-empty |
| | `scopeExamined` | what the owner examined, such as refs; non-empty list of non-empty strings |
| `map-integration` | `destination` | `{repository, ref, commit}`: the subject's repository, `refs/heads/<default branch>`, and a commit the tip reaches |
| | `before`, `after` | the landing boundary: distinct commits, `before` an ancestor of `after`, `after` an ancestor of `destination.commit` |
| | `landingCommits` | non-empty, distinct commits each reachable from `after` and not from `before`, including `landingSubject.head` |
| | `landingSubject` | a clean Git subject in the same repository with verified evidence and changes against its review base, whose `head` is `after` |
| | `landingAcceptanceId` | id of `landingSubject`'s only active judgment, which must be an `accept`; required when its tree differs from the subject's or the subject was dirty; otherwise not read, and may be null |
| `continue-after-integration` | `history` | one `{subject, observationDigest}` per positively integrated subject of the task, the decision's own subject included, and no others |
| | `observationDigest` | the subject's current observation digest (below); a changed observation invalidates the continuation |
| | `previousRequestId` | the request id of the attempt that produced `subject`; must differ from `newRequestId` |
| | `newRequestId` | the current request id, equal to `request.id`; every integrated subject's own request must differ from it |
| | `reopenAuthorityRef` | non-empty reference to the source owner's instruction reopening or re-scoping the integrated work |
| `retract-reconciliation` | `decisionId` | id of an active `not-integrated`, `map-integration` or `continue-after-integration` on the same subject, which then stops counting, or of an active `evidence-unavailable` it restores ([retention](attempt-resolution.md#retention)) |
| `evidence-unavailable` | `missing` | non-empty list naming the lost evidence; only `execution-log:`, `artifact:`, `document:` and `retry-consumption:` entries can be restored, and prose entries can be corrected into them |
| | `recoveryTried` | non-empty list of the recovery already attempted; recorded, not checked |
| | `affectedOperations` | non-empty list of the operations the loss blocks; a restoration accepts only `resolution`, `retry` and `admission` |
| | `owner` | who is responsible for the evidence; shown with `missing` in the `evidence-unavailable` issue |
| | `subject` | may be `{kind: "unknown", attempt}` when the subject itself is lost |
| `authorize-retry` | `mode` | `fresh` (new work from the default branch) or `fix` (repair of the predecessor) |
| | `startCommit` | `fresh`: a commit on the default branch; `fix`: the predecessor's `head` |
| | `reviewBase` | `fresh`: equal to `startCommit`; `fix`: the predecessor's `reviewBase` |
| | `constraints` | what the retry may use (next table) |
| | `continuationId` | id of the active `continue-after-integration`; required when the task has positive integration, null otherwise |
| | `comparisonSubjects` | the exact subjects of every unsuperseded attempt whose `touched` is true or `"unknown"` and whose judgment is `pending` or `conflict`, which the retry may run beside; each listed must still be in that set |
| | `fix` | null for `fresh`; for `fix`, the fix details (next table) with `predecessor` equal to the decision's clean Git subject |
| `revoke-retry` | `grant` | the revoked grant's reference `{attempt, id, digest}`; `subject` and `request` must equal the grant's |

| Value | Field | Meaning and allowed values |
| --- | --- | --- |
| `constraints` | `kind`, `kindDigest` | the kind's `name` and the SHA-256 of its canonical parsed definition; a changed kind refuses the retry |
| | `workerModel`, `reviewerModel` | exact model ids current policy must still grant. A Claude Code reviewer uses its native id. |
| | `reviewRoute` | optional closed object `{name, digest}`: policy alias plus SHA-256 of the canonical route entry, including both pin digests |
| | `tools` | the worker's tools, a subset of the kind's |
| | `budget`, `reviewBudget` | worker and reviewer ceilings: any of `usd`, `tokens`, `wallSeconds`, each positive; policy may narrow them |
| | `checksWallSeconds` | positive ceiling on the checks |
| | `reviewMode` | `passing` or `any-change` ([command](attempts.md#command)) |
| `fix` | `predecessor` | the subject being fixed |
| | `fixer` | the actor making the fix; for a registration, equal to its `fixer` |
| | `findingIds`, `unverifiedIds` | refs from the predecessor's bound review that the fix addresses |
| | `instructions` | non-empty text for the fixer; a `fix` retry passes the whole `fix` object to the worker |
| | `cost` | null, or the reported cost `{tokens, catalogUsd, wallSeconds, humanMinutes, provenance}`: each number non-negative or null, `provenance` the non-empty source of those figures; shown in reports, never checked |

A retry of an explicitly routed predecessor preserves the exact review route
binding and reviewer model. Authorization and consumption check the binding and
caps against that attempt's admission evidence and recompute the grant under
current policy and the bound kind. A changed pin, missing or added binding,
or wider budget refuses. A default-Pi predecessor keeps the schema-1 encoding
with no review route field.

An observation digest is `sha256` (lowercase hex) of the UTF-8 string that
`canonicalJson` in `src/request.ts` produces for `{attempt, subject, state,
destination, landingCommits, before, after, evidence, creditedAttempt}`, taken from the
current observation ([observations](#observations)), with `destination` reduced to
`{repository, ref}` (its `commit` dropped) or null, and `issues` left out
(`observationDigest`, `src/resolution/resolution.ts`).

A correction keeps its family: judgments (`accept`, `request-changes`, `defer`,
`acknowledge-no-artifact`), reconciliations (`not-integrated`, `map-integration`,
`continue-after-integration`, `retract-reconciliation`), or the action itself.

Subjects ([shared values](attempt-record.md#shared-values)): a Git subject binds `head`
(identity matters even at an equal tree), `tree` (dirty and untracked non-ignored bytes
included), `patchDigest` (the patch and paths from `reviewBase` to `tree`) and
`dirtyDigest` (the diff from `head` to `tree`, null when clean); a `no-artifact` subject
binds the log through its first `ended`; a document subject binds the sealed
`proposal.json` (`digest`) and the frozen `input.json` (`inputDigest`) of its attempt,
in its `format` ([proposals](proposals.md#document-and-subject)). `{kind: "external", attempt, reference,
revision, digest}` parses, but no reader verifies it.

Attempt ids are canonical ULIDs, digests 64 lowercase hex characters, Git objects full
40- or 64-character ids. Canonical JSON (`canonicalJson`) sorts object keys at every
depth, omits fields whose value is undefined, keeps array order, writes each scalar as
`JSON.stringify` does, and adds no whitespace; a decision's digest is the SHA-256 of its
canonical JSON. No string may hold an absolute, home (`~`, `$VAR/`) or `file:/` path, a
backslash, a `..` segment, or a control character other than tab, newline and carriage
return.

The parser refuses (`decision-invalid`) an unknown action or field, unsorted or
repeated expectations, `accept` or `request-changes` of a `no-artifact` subject,
`acknowledge-no-artifact` of any other, an `authorize-retry` with `replaces`, a `fresh`
grant with `fix` or with unequal bases, a `fix` grant without `fix`, a document subject
whose `format` is not `<name>/<version>`, and a document in `supersede` (either side),
`not-integrated`, `map-integration` (subject or landing subject) or
`continue-after-integration` (subject or history).

## Source notes

A source-owned decision travels as its canonical bytes, without a trailing newline,
attached to its task as `<id>-<sha256>.json` with caption `<action> on attempt
<attempt> by <actorDisplay>`, plus a typed note:

```text
attached: <name> (<N> bytes): <caption>
band: attempt <attempt> — resolution {"action":…,"actorDisplay":…,"id":…,<carrier>}
```

`actorDisplay` is the human's name or `harness/model`, CR and LF flattened to spaces.
The envelope holds exactly those four keys, with one carrier:

| Carrier | Holds | Used for |
| --- | --- | --- |
| `attachment` | `{path: "tasks/files/<task-id>/<name>", digest}` | every source-owned decision |
| `decision` | the decision inline | decisions of at most 256 canonical bytes; no valid decision is that small |
| `retry` | `{attempt, id, digest}` | `authorize-retry`, `revoke-retry`: an index of the predecessor's local record, never a grant |
| `registration` | `{operationId, inputDigest, subject}` | `register-external-fix`; `operationId` equals `id` |

A reader accepts a note only when the inventory names the file once, inside the task's
records directory, as an owned regular file whose bytes match the ledger note's count
and the filename digest, and the strict payload's id, action, attempt, source and
display agree with the envelope. A typed lookalike that fails is `invalid`
(`resolution-invalid`). A verified attachment without its typed note is a passive
orphan: never a decision, never evidence of ownership. Notes are classified
`resolution`, `resolution-attachment`, `execution`, `other` or `invalid`.

## Observation inputs

`band resolve record` treats an object with an `operation` field as an observation.
Both operations take `schema`, `id` (the operation id), `at`, `source`, `request`,
`actor`, `recorder`, `authorityRef` and `expectedDecisionIds` as a decision does (no
`reason` or `replaces`), and `workspace`: the absolute, normalized path of a checkout
on this host, which never enters a portable record.

| `operation` | Further fields |
| --- | --- |
| `register-external-fix` | `subject` (the predecessor's clean Git subject), `fixer` (equal to `fix.fixer`), `fix` (`predecessor` equal to `subject`), `reviewBase` (the predecessor's) |
| `capture-artifact` | `attempt`, `startCommit`, `reviewBase` |

The intent is the input without `workspace`; `inputDigest` is its canonical SHA-256. A
registration's `created` event holds `registration` `{operationId, inputDigest, intent,
localIntent}` (`localIntent` the full input) with `fix` and `fixes`
([admission events](attempt-record.md#admission-and-claim-events)). Its proof,
`registration-<operationId>-<inputDigest>.json`, is attached with caption `external
registration <operationId>` and holds canonical `{schema: 1, intent, subject,
manifest}`: the new subject and its [manifest](attempt-record.md#artifact-manifest),
whose `subject.startCommit` is the predecessor's `head` and `reviewBase` the intent's.
The filename binds the intent; `manifestDigest` binds the manifest. A capture appends
`artifact-captured` `{operationId, intent, subject}`, `intent` the full input.

## Report

`band resolve inspect` and `reconcile` print:

| Field | Meaning |
| --- | --- |
| `nextActions` | one line per attempt that counts or has issues: recover it, judge it, or check integration and completion |
| `source` | `identity` (the source id), `status` (the task's) |
| `currentRequest` | the bound request, or `{id: null, reason: "current request unbound; supply exact action and local inputs"}` |
| `authority` | `{basis: "supervised-source-instruction", authenticated: false}` |
| `review` | the [review count](sweep.md#review-capacity) plus `unboundAttempts`, the number of ids too malformed to show |
| `observations` | one per subject known for the task, current or historical ([observations](#observations)) |
| `resolution` | `source`, `decisions` (source decisions and local retry records), `noIntegration` (`{reference, issues}` per active `not-integrated`), `attempts`, `evidence`, `retryGrants`, `issues`, `notesSince` |

`attempts[]`: `id` (null unless a canonical ULID), `subject`, `request` (or `{id: null,
reason: "historical request unavailable"}`), `touched`, `judgment`, `supersededBy`,
`integration` (an observation), `ended` (the end reason; `recorded` for a nonstandard
one; null while unfinished), `countsReview` (true, false or `"unknown"`), `issues`,
`agentVerdict` (the last `verdict` outcome), `evidenceRef` (`attempt:<id>`), and on a
document attempt `selectedRound` (`1`, `2` or null), `unreviewed` (sealed drafts after
the selected reviewed round, or all unreviewed drafts when no round has a bound review),
and on `document-revision/1` `revision` (`round`, `deadlineMs`, `expired`, `heldSlots`,
`waitingQuestion` with `questionId`, `cutoffMs`, `resumeCommand` and `cancelCommand`, and
top-level `cancelCommand` while unfinished).
For a document attempt, `subject` is the highest round with a verified bound review, else
the latest sealed document, else `terminal-subject`; for a Git attempt it is the last
`artifact` or `terminal-subject` event's, else the one subject every active decision names,
else null. `touched` is true once claimed or reported, while unfinished after `claiming`,
or when the task's park or a lifecycle note names it; false without `claiming` or after
`claim-refused`; otherwise `"unknown"`.

`evidence[]`: `subject`, `reviewBound`, `checks` (`code`, `signal`, `timedOut`,
`stopped`, `failed`), `findingRefs` (`id`, `severity`), `unverifiedRefs`, `issues`. A
document's review is bound only when its `packet` matches the subject
([review](proposals.md#review)); another packet is `review-evidence-invalid`.
`retryGrants[]`: `reference`, `confirmed` (recorded and its `retry-published` receipt
present), `consumedBy`, `revoked`, `usable`, `issues`. `notesSince`: `state` (`known`,
`unknown`), and `count` and `otherCount` (notes other than resolution notes) appended
since the newest attempt's `noteCursor`, both null when `state` is `unknown`. Issues in the report are `{check, attempt}`.

## Observations

`attempts[].judgment` is the active source judgment of the attempt's current subject:

| Value | Meaning |
| --- | --- |
| `pending` | no active `accept`, `request-changes` or `acknowledge-no-artifact` binds it; `defer` keeps it here |
| `accepted` | an active `accept` binds it |
| `request-changes` | an active `request-changes` binds it |
| `acknowledged` | an active `acknowledge-no-artifact` binds its `no-artifact` subject |
| `conflict` | a `decision-conflict` on the attempt, or active judgments that disagree (`judgment-conflict`) |

An observation (`observations[]`, `attempts[].integration`, the sweep decision's
`observations`) is `{attempt, subject, destination, landingCommits, before, after,
state, evidence, creditedAttempt, issues}`. `destination` is `{repository, ref, commit}`:
the project, `refs/heads/<default branch>` of its main checkout and the tip read, or
null. `landingCommits`, `before` and `after` bound the landing; they are empty or null
when none is known. `evidence` holds `destination:<repo>:<ref>`, `landing:<commit>`,
`before:<commit>`, `after:<commit>`, `mapping:<id>`, `asserted-by:<actor>`,
`reachable:<head>` and `included:<head>` strings. `creditedAttempt` names the fix
credited by `included-via-fix`, else null. `issues` are `integration-unavailable`,
`integration-conflict` or `integration-reconciliation-required`, the last a gap a
decision may close ([integration](attempt-resolution.md#retry-integration-and-capacity)).

| `state` | Meaning |
| --- | --- |
| `observed-ancestry` | a clean subject with changes whose `head` the tip reaches, introduced by a first-parent commit (`head` itself or a two-parent merge of it) whose result matches the subject on every deliverable path and that changes no other path |
| `confirmed-mapping` | an active, unretracted `map-integration` verifies ([integration](attempt-resolution.md#retry-integration-and-capacity)); Git proves reachability, not equivalence |
| `included-via-fix` | the subject is a fix predecessor: its verified lineage (a consumed `fix` grant or a registration) ends in an accepted, positively integrated fix whose landing first made the subject reachable |
| `not-observed` | Git was read, but the subject is dirty, unchanged from its review base or not reached; this asserts nothing |
| `unknown` | Git, objects or subject unreadable, including a default branch that cannot be read; another repository; a decision conflict; an `external` or missing subject; a reachable subject whose landing changed or added paths (`reachable:<head>`); conflicting observations; or an invalid positive proof |
| `stale` | a mapping whose destination commit the tip no longer reaches |
| `not-applicable` | a `no-artifact` or document subject, even when the default branch cannot be read; an `external` subject is `unknown` instead |

The sweep decision's `retry` is `{required, common, grants: [{id, issues}]}`.
`required` is true when any attempt is touched or `"unknown"`; `common` holds the
issues that block every grant; a grant whose `issues` is empty is eligible. Its issues
are `{check, detail, attempt}`, with a detail holding a host path replaced
([decisions](sweep.md#decisions)); the checks are listed under
[retry admission](attempt-resolution.md#failures).
