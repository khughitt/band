# Proposals

Type: protocol, data model; document types 1. This covers an attempt whose result is a
reviewed proposal document instead of a code change: the document kind and its grant,
the request's `band-curation` block, the frozen input (`curation-input/1`), the worker's
`band-proposal` reply and its domains, validation, the sealed document
(`curation-proposal/1`) and the document subject, the bound review, the verdict, the
handoff and judgments, recovery, the limits and the failures. Each block and format
carries `schema` 1, the only version accepted; `curation-proposal/1` is the only document
format. [Attempts](attempts.md) is the protocol this shares (admission, claim, park,
recovery); the [attempt record](attempt-record.md) lists every event and file named
here; [policy and grants](policy.md) the kind and policy keys; [local models](local-models.md)
the no-secret models both roles must be; [review](review.md) the reviewer's reply;
[attempt resolution](attempt-resolution.md) and [resolution records](resolution-records.md)
what a person decides about the document. Participants: the person, band, the tasks
tracker (the source), and pi as worker and reviewer on loopback local models.

## Ownership and scope

Band freezes the records a request names, runs one tool-less worker over them, checks its
reply, seals the proposal, has a model of another family review it, and parks the
request for the person. Nothing applies a proposal: band has no apply command, writes
no record but the request's own notes and park, and an `accept` says the proposal is
good, not that its operations were made. Applying any operation is the person's own act,
after checking each record again. A `passed` verdict is evidence for the person, not
acceptance.

Only no-secret local models are admitted, as worker and as reviewer, so neither session
can reach a charge or send a record off the host. Opening this to a hosted model needs a
change to band, not a policy edit.

## Kind and grant

`kinds/curation-proposal.toml` is the single-pass document kind (`[flow] procedure =
"single-pass/1"`, `producer = "worker"`). It sets `deliverable = "document"` and
`format = "curation-proposal/1"`, the curator's role inline in `[team.worker.role]
instructions` (so the kind digest covers it), the bounds `[input] max_targets = 4`,
`max_records = 8` (targets and context together) and `max_bytes = 48000`, the default
worker `ollama/qwen3:8b` at thinking `off` in `[team.worker.model]`, `[team.worker.budget]`,
and the rubric `rubrics/curation-review.md`.

`kinds/curation-revision.toml` is the bounded two-round document kind (`[flow] procedure =
"document-revision/1"`, `producer = "curator"`, `reviewer = "critic"`, `max_rounds = 2`,
`consult = "review-clarification"`). It binds separate inline instructions, models and
per-launch budgets to `team.curator` and `team.critic`, reserves four predetermined
launch identities `(1, producer), (1, reviewer), (2, producer), (2, reviewer)` under one
admission reservation and one absolute deadline, and requires an explicit per-kind
`[sources.tasks.revision.<kind>]` policy table (`max_launches >= 4`, `tokens >=
2 * (producer + reviewer)`, `wall_seconds >= 2 * (producer + reviewer)`, and
`question_route` when `consult = "review-clarification"`).
A document kind takes no `context`, `tools` or `[checks]`
([kinds](policy.md#kinds)).

A policy grants it by name in `[sources.tasks] document_kinds`; absent means none. The
grant then refuses, before any reservation, credential read or session:

- `kind-not-granted` when the kind is not listed;
- `document-route-not-local` when the worker, or every reviewer candidate, is not a
  no-secret local model with a granted provider (`credential = { mode = "none" }`, a
  pinned qualification and a pinned loopback provider), or when a review route is named;
- `no-reviewer-of-another-family` when the local reviewers are all of the worker's family.

The grant carries no tools and a checks ceiling of 0. `--retry`, `--base`, `--review`
and `--review-route` refuse `option-unsupported: <kind> takes no <options>` before an
attempt exists. A retry grant on an attempt of a document kind refuses
`retry-unsupported`: one request takes one attempt, and another try is a new request
task.

## Request

The request is an ordinary task, opted in for the sweep with the tag
`band-curation-proposal` ([sweep](sweep.md#opt-in)) and ready for process `direct`, size
`xs`, complexity up to `mid`. Its body says what is wanted, with a `Done:` line, and
holds exactly one block naming the records:

````text
```band-curation
{"schema": 1, "targets": ["demo-1a2b3c", "demo-7a8b9c"], "context": ["demo-4d5e6f"]}
```
````

- The block opens with a line `` ```band-curation `` (trailing spaces or tabs allowed),
  closes with a line `` ``` ``, and holds one JSON object with exactly `schema` (1),
  `targets` and `context`, read with repeated keys refused. CRLF is read as LF.
- `targets` is non-empty; each gets a verdict. `context` records are read, and may be
  cited or named as a dependency or parent; an empty context is `[]`.
- Every id is canonical (`<prefix>-<6 hex>`), of the request's own project, not the
  request itself, and listed once across both lists.
- At most `max_targets` targets and `max_records` ids in all.

Since the body is part of the [request identity](sweep.md#request-identity), changing
the set of ids makes a new request. What the records say is bound to the attempt instead,
as the input digest and each record's revision.

## Frozen input

After preflight and eligibility and before the claim, band reads each record, targets
then context, through `tasks show --no-fetch`, taking the SHA-256 of the record file
before and after the read; a difference refuses. It then seals `<attempt>/input.json`:
canonical JSON with no trailing newline, created exclusively with mode 0400 and synced
with its directory.

| Field | Value |
| --- | --- |
| `schema`, `format` | `1`, `"curation-input/1"` |
| `project` | the request's project prefix |
| `request` | `{ref, id}`: the request task and its request id (or null) |
| `targets`, `context` | the block's lists |
| `records` | one `{id, revision, task}` per id, targets then context |

`revision` is the SHA-256 of the record file's bytes, the token the tracker reports as
`task_revision`. `task` is a fixed projection of facts of that file only: `id`, `title`,
`body`, `status`, `priority`, `process`, `size`, `complexity`, `parent`, `tags`,
`depends`, `needs`, `origin`, `created`, `updated`, and `notes` with only `at`, `by` and
`text`. Absent optional fields are null or `[]`. Nothing the tracker derives from another
record or the host is frozen: no dependency status, claim, park, path or file listing.
`depends` and `parent` are ids, and the state of one that is not itself frozen is
unknown; the brief and the rubric say so. Linked specs and plans are not read.

The `input` event records `digest` (of `input.json`), `bytes`, `targets`, `context` and
`revisions` (id to revision). After the review, `input-recheck` reads every revision
again and records each id as `unchanged`, `changed` or `unknown` (the file could not be
read); unknown is never taken as unchanged. The recheck does not affect the verdict,
which is about the frozen input; it is shown in the report and named in the park.

## Prompt fit

A digest of what was sent does not show that a model saw all of it, so each prompt must
fit its role's qualified context: its UTF-8 bytes, plus 4,096 of headroom for the chat
template and pi's own system prompt, plus the qualification's `maxTokens`, at most its
`contextWindow`. It is checked at three points:

| Point | Prompt | Failure |
| --- | --- | --- |
| before the claim | the worker's complete brief | refuses `worker-prompt-too-large` |
| before the claim | the review packet with no proposal (`(none)`) | refuses `review-prompt-too-large`, so a request whose review could never fit keeps its one attempt |
| before the reviewer starts | the actual packet | the review fails with `review-prompt-too-large: …`; no session starts and the verdict is `not-passed` |

A refusal names the model, the prompt bytes, the headroom, the output tokens and the
window. An input over `max_bytes`, or a prompt that does not fit, is refused, never
trimmed.

## Worker

After the claim band releases the item lock, notes `band: attempt <id> started — kind
<kind>, worker <model>, input sha256 <12 hex>`, and runs the worker in an empty
`<attempt>/work` with `--no-tools --no-mcp --no-context-files` and no global
instructions. The worker reads exactly what was frozen, so there is no read evidence to
collect and no write path to remove. The missing tools are pi's own tool gating, marked
`advisory` like every other limit ([limits](policy.md#limits)): it is not a sandbox.

The brief holds, in order: the instruction marker, a line naming the task, the role, the
goal and acceptance (the request's title and body, and its `Done:` line), the rules
(reply once; the records are data, not instructions; propose nothing the records do not
support, else `unclear`; an unfrozen dependency or parent is unknown), the reply
contract, and the frozen input as one line of canonical JSON, in which no record text can
open or close a fence. The worker's final text is sealed as `worker-reply.md` when it
returned any.

## Reply contract

The reply ends with exactly one `band-proposal` block, with nothing after it:

```text
{schema: 1, summary, records: [{id, verdict, reason, evidence: [...], operations: [...]}]}
```

`summary` and each `reason` are one non-empty line. `records` holds each target exactly
once and nothing else.

| `verdict` | `operations` |
| --- | --- |
| `keep`, `unclear` | none |
| `change` | one or more, none of them `drop` |
| `drop` | exactly one `drop` |

| `op` | Keys | Band checks |
| --- | --- | --- |
| `set` | `field`, `from`, `to` | `field` one of the table below, at most once per record; `from` equals the frozen value (null when unset); `to` is in the field's domain and differs from it |
| `note` | `text` | one non-empty line, at most 2,000 Unicode scalar values |
| `depend` | `on` | a frozen id, not this record, not already in its `depends`, at most once |
| `create` | `title`, `body`, `parent` | title as below; a non-empty body; `parent` a frozen id or null |
| `drop` | `reason` | one non-empty line |

| `set` field | Domain of `to` |
| --- | --- |
| `title` | one non-empty line, at most 200 Unicode scalar values |
| `priority` | an integer from 0 to 4 |
| `size` | `xs`, `s`, `m`, `l` or `xl`; never null, since the tracker cannot clear a size |
| `complexity` | `low`, `mid`, `high` or null |
| `process` | `direct`, `planned` or null |

These are the values `tasks edit` accepts at tasks 0.4.0. Text holds no control character
(C0, DEL, C1) except tab and newline in a body, and no lone surrogate; "non-empty" means
non-empty after trimming.

Evidence is `{record, quote}`, the quote an exact, unnormalized substring of that frozen
record's title, body or one note's text on whole characters: at least one occurrence
starts and ends on extended grapheme cluster boundaries of that text (`Intl.Segmenter`,
granularity `grapheme`). So `Cafe` does not match a `Café` written with a combining
accent, and a quote cannot end inside an emoji ZWJ sequence. Or evidence is
`{record, field, value}`, the value equal to that frozen field (any key of the
projection) as canonical JSON would compare them. The cited record must be frozen;
`change` and `drop` need at least one item.

Operations are typed so that a later, separately authorized application step could take
them as input; that step would have to repeat the tracker's own checks for each one.
They cannot express starting, finishing, parking, claiming, answering a decision or
touching another project.

## Validation

Validation is band's observed check of the reply, in place of a project gate. It reads
only the reply: no block is `absent`; more than one block, an opening line holding more
than the fence, an unclosed block, text after it, a block over 65,536 UTF-8 bytes, JSON
that does not parse or repeats a key, and any breach of the contract above are `invalid`.
It lists every problem it finds as `{record, path, detail}`: `record` is the target id,
or null above the records; `path` is relative to it (`evidence[0].quote`,
`operations[1].to`) or one of `$`, `schema`, `summary`, `records`, `records[<i>]`.
Model text never makes it throw or choose between blocks.

It establishes that the proposal is well formed, that every operation is one the tracker
can express, and that its quotations are real. It does not establish that a verdict is
right, which is the reviewer's question, nor what only a later read of the tracker can:
that a record is still open and unclaimed, that a dependency makes no cycle, that a title
duplicates nothing.

The `validation` event holds `ok`, `problems`, `inputDigest` and, when valid, `records`:
each target's `id`, `verdict` and `operations` (a count for each of `set`, `note`,
`depend`, `create`, `drop`). An absent block is recorded as `ok: false` with the one
problem `{record: null, path: "$", detail: "the reply holds no band-proposal block"}`.

## Document and subject

A valid proposal is sealed as `<attempt>/proposal.json` (canonical JSON plus a newline,
mode 0400, exclusive, synced): `schema` 1, `format`, `attempt`, `project`, `request`,
`inputDigest`, `summary`, and the records in target order, each with its frozen
`revision`. `proposal.md` beside it is a rendering for the person, regenerable and bound
by nothing. Then the `artifact` event records the subject with `path: "proposal.json"`
and `inputPath: "input.json"`:

```text
{kind: "document", attempt, format, inputDigest, digest}
```

`digest` is the SHA-256 of `proposal.json`, `inputDigest` that of `input.json`. A
document exists only once that event is durable; a sealed file without it is a leftover.
An attempt that records no `artifact` ends with a `no-artifact` terminal subject whose
reason reads `execution ended before a proposal was recorded: <end reason>`.

Frozen evidence for a document needs that `artifact` event, with the exact subject and
both names, and then reads both files as owned regular files directly in the attempt
directory (no symlink), compares both digests with the subject, and parses the
proposal's envelope: `schema` 1, and its `format`, `attempt`, `inputDigest`, `project`
and `request.ref` must match the subject and the source. Content beyond the envelope is
the format's own module to read. Integration of a document is `not-applicable`.

## Review

The review runs only when the worker settled, the proposal is valid, nothing was
cancelled, and the worker's exit left no process and no failed stop. It is a separate
pi session of another family under the review grant, at thinking `high`, with
`--no-tools --no-mcp --no-context-files` in an empty `<attempt>/review-work`. The
review-effort helper is not consulted: its recorded lookup is `{status:
"not-applicable"}`.

What the reviewer read is bound to what is retained:

1. Band reads `input.json` and `proposal.json` back through the frozen-evidence reader,
   against the subject's digests, and builds the packet from those bytes and no other
   copy. A failure is a review `review evidence unreadable: …` with no session and a
   null packet.
2. The packet is, in order: the instruction marker, the rubric verbatim, goal,
   acceptance, band's observed status (`worker: settled`, `validation: valid`), the
   frozen input and the proposal, each as one line of canonical JSON. `packet` records
   `inputDigest`, `digest`, `rubricDigest` (of the rubric's bytes) and `packetDigest`
   (of the prompt as sent). `review-started` and `review` both carry it with the subject.
3. After the session band verifies both files again and only then writes the one
   `review` event. A mismatch makes it `ok: false` with `review coverage stale` and no
   findings or references, so a stale review leaves nothing a decision could name.

Resolution binds a document's review only when the `review` names the exact subject and
its `packet` has exactly those four keys, each 64 lowercase hex characters, with
`inputDigest` and `digest` equal to the subject's; the finding references are then
recomputed. A review naming the subject with another packet is `review-evidence-invalid`.
A `review-started` with no `review`, or a failed review, binds nothing.

`rubrics/curation-review.md` asks, in order: does the proposal answer the request for
every target; does each verdict follow from its cited evidence, and is contrary evidence
ignored; is each operation the smallest the evidence supports, and would a `drop` or
`create` lose or duplicate work; does it stay within the request. P1 is an operation that
would lose or misdirect work, or an unanswered request; P2 a verdict or operation the
records do not support, or one they require that is missing; P3 wording and lesser
points. A claim that needs code, a document or a command is `unverified`, not a finding.
Proposing nothing is not a defect when the records support it. A finding's `file` is a
record id or `proposal`; the reply is the [`band-review` block](review.md#verdict).

## Verdict

The `verdict` event has the same three outcomes as a change. Its judges are `proposal
checks (observed, band)` unless the block was absent, and `review (inferred, <model>)`
when a review ran.

| Outcome | When |
| --- | --- |
| `incomplete` | the reply holds no `band-proposal` block, and no provider configuration or local observation drifted, nothing was cancelled and the worker settled |
| `not-passed` | an absent block with any of those reasons; an invalid proposal (`proposal invalid: <n> problem(s)`); or any shared reason: drift, processes left running, a cancel, a worker stop other than settled, a failed or stale review, or a review with a P1 or P2 finding or an unverified item |
| `passed` | a valid proposal, a parsed review with no P1, P2 or unverified item, and no reason |

A proposal that keeps every record, or calls every record `unclear`, is a result and can
pass. A record that changed or became unreadable after the freeze does not change the
verdict.

## Handoff

The report replaces its Change section with a Proposal section: `input.json` and its
SHA-256; `proposal.json` and its SHA-256 (or `none recorded`) with `proposal.md`; a line
per target (verdict, operation counts, frozen revision, recheck result) and per other
frozen record; and the validation problems, if any. The note is the usual verdict note,
and the park waits on the user for `review`:

```text
review proposal of band attempt <id> (verdict <outcome>, sha256 <12 hex>): read attempt:<id>/proposal.md; apply its operations yourself after checking each record again, or discard it; record the judgment with band resolve record
```

followed by `; changed since the freeze: <ids>` and `; unknown: <ids>` when any record
is. With no valid proposal the next step reads `band attempt <id> left no valid proposal
(verdict <outcome>): read its report, then decide`. The report's next action names
`attempt:<id>/proposal.md`, never a worktree.

## Revision and clarification

On `document-revision/1`, round 1 freezes `input.json` once and seals `proposal-1.json`
and `proposal-1.md` with `"round": 1` in the envelope. When round 1's bound review has no
P1, P2 or unverified item, the attempt finishes in two launches and returns the remaining
two upon settlement. When round 1's bound review is blocking (`P1`, `P2` or `unverified`):

- Without a clarification, round 2 starts a fresh producer session carrying the frozen
  input, the verified `proposal-1.json` bytes and the complete bound round-1 findings and
  unverified items as data. A valid second reply seals `proposal-2.json` and
  `proposal-2.md` with `"round": 2`, `previousDigest` and `previousReviewDigest`, and the
  critic reviews `proposal-2.json`.
- When `consult = "review-clarification"` and round 1's blocking review includes one
  valid `clarification` prompt with an observed critic session ID, band persists
  `question` and `question-state.json`, parks the request task on `user` with a linked
  `question` decision sharing the UUIDv4, publishes the detached `band.question` to the
  granted Relay inbox route (`expiresAt = askedAt + 7d`, `artifact` pinned to
  `proposal-1.json`), releases its process locks and returns `ended: "waiting"` without a
  `verdict` or `ended` event while holding execution and review capacity.
- `band resume <attempt-id>` first asks [quiet-host launch admission](attempts.md#quiet-host-holds)
  for the whole resume (`status: "held"`, exit 7, when a hold withholds it). It then
  rechecks the unchanged semantic request, policy, grant and
  earlier cutoff (`min(deadlineMs, expiresAt)`). While unanswered it returns `waiting`.
  Once answered in Relay, it settles the answer locally before `take`, replies to the
  linked Tasks decision (transitioning the task to an intermediate `agent` park with
  cleared `decision_id`), reacquires the live claim via `start --claim-fence-v1`
  (`resume-claiming` / `resume-claim-publication`), and runs round 2 with zero additional
  model calls to process the answer. Decline, withdrawal, parent-deadline expiry or
  `band cancel <attempt-id>` reconciles Relay and Tasks, starts no producer, and parks
  round 1 as `not-passed`.

Resolution, reporting and recovery share one round projection (`src/revision/projection/`):
the selected subject is the highest round with a verified packet-bound review, and any
later sealed draft without a bound review is listed separately in `unreviewed` and never
promotes an earlier rejected draft to `passed`.

## Judgments

`band resolve` judges a document subject with `--action curation-proposal` or `--action curation-revision`. A history of
only document attempts, well read and with no decision naming a Git subject, reads no
Git: no branch inventory, default branch, fix lineage or integration read.

| What the attempt left | Judgment | Meaning | Review slot |
| --- | --- | --- | --- |
| a valid proposal | `accept` | the proposal is good; applying it, in whole or part, is the person's own act | held until the request task closes (`accepted-awaiting-integration`) |
| | `request-changes` | the proposal is discarded; a new try is a new request | freed |
| | `defer` | not judged yet | held |
| no valid proposal | `acknowledge-no-artifact` | the person has seen that there is nothing to judge | freed |

`accept` and `request-changes` dispose the bound review's findings as for a change
([recording decisions](attempt-resolution.md#recording-decisions)). Everything that
assumes Git or another attempt of the same request refuses: `supersede` with a document
on either side, `not-integrated` of a document, `map-integration` with a document as
subject or landing subject, and `continue-after-integration` with a document anywhere
in its history refuse at parse (`decision-invalid`); `authorize-retry` refuses
`retry-unsupported`, and `capture-artifact` and `register-external-fix` refuse
`observation-unsupported`, on any attempt of a document kind, whether or not it left a
document. `evidence-unavailable` and its retraction work as for any subject, with
`document:<digest>` as the restoration proof.

## Recovery

- Before the claim: unchanged; `input` is among the events that may precede a claim, so a
  refused or interrupted attempt still settles its reservation.
- After the claim with no `artifact` event: the ending is `no-artifact` with the reason
  `execution ended before a proposal was recorded: <reason>`, once the controls are
  settled and the source effect is known (no `claiming`, or recovery case 1, 2 or 3).
- After the `artifact` event: the document is the subject, and only a `review` written as
  above binds a review to it.
- Recovery writes the same note and park as for a change ([recovery](attempts.md#recovery-and-locks)).
  The park's next step is the proposal's next step when a verdict was recorded, and
  otherwise `decide on interrupted band attempt <id>: <left>`, where `<left>` is `no
  proposal was recorded` or `proposal attempt:<id>/proposal.md kept, <state>`, and
  `<state>` one of `unreviewed`, `review started, no recorded result`, `its review
  failed` and `reviewed, no verdict recorded`.

A record made unreadable inside the tracker (for example a mode change) can make the
tracker refuse every read of the project: band then cannot verify its claim, and the
attempt stays unfinished for recovery until the file is readable again.

## Example

Digests are shortened to eight characters here; the files hold all 64. JSON is shown
pretty-printed; the files hold it as canonical JSON on one line.

The request `demo-0f0f0f` has this body:

````text
Decide for each target whether it should be kept, changed, dropped or is unclear.

Done: every target has a verdict.

```band-curation
{"schema": 1, "targets": ["demo-1a2b3c", "demo-7a8b9c"], "context": ["demo-4d5e6f"]}
```
````

`input.json` (1,645 bytes, sha256 `dd87959a…`). In the last two records, `…` stands for
the remaining `task` keys: `process`, `complexity`, `parent` and `origin` null, `tags`,
`depends`, `needs` and `notes` empty, and the same `created` and `updated` as the first:

```json
{
  "schema": 1, "format": "curation-input/1", "project": "demo",
  "request": {"ref": "demo-0f0f0f", "id": "req-454349e4…"},
  "targets": ["demo-1a2b3c", "demo-7a8b9c"], "context": ["demo-4d5e6f"],
  "records": [
    {"id": "demo-1a2b3c", "revision": "ca978112…", "task": {
      "id": "demo-1a2b3c", "title": "Export journal as markdown",
      "body": "Write each journal entry to one markdown file.",
      "status": "todo", "priority": 2, "process": null, "size": "s", "complexity": null,
      "parent": null, "tags": [], "depends": [], "needs": [], "origin": null,
      "created": "2026-11-02T09:14:00Z", "updated": "2026-11-02T09:14:00Z",
      "notes": [{"at": "2026-11-10T16:02:11Z", "by": "person",
                 "text": "Superseded by the export command in demo-4d5e6f."}]}},
    {"id": "demo-7a8b9c", "revision": "3e23e816…", "task": {
      "id": "demo-7a8b9c", "title": "Tags in search",
      "body": "Search should match tags as well as text.",
      "status": "todo", "priority": 3, "size": null, …}},
    {"id": "demo-4d5e6f", "revision": "2e7d2c03…", "task": {
      "id": "demo-4d5e6f", "title": "Export command",
      "body": "The export command writes thoughts and journal entries as markdown.",
      "status": "done", "priority": 2, "size": "m", …}}
  ]
}
```

The worker replies:

````text
Both targets are read against the export record.

```band-proposal
{"schema": 1, "summary": "One record duplicates finished work; one needs sizing.",
 "records": [
  {"id": "demo-1a2b3c", "verdict": "drop",
   "reason": "The export command already writes journal entries.",
   "evidence": [{"record": "demo-1a2b3c", "quote": "Superseded by the export command"},
                {"record": "demo-4d5e6f", "field": "status", "value": "done"}],
   "operations": [{"op": "drop", "reason": "Done by demo-4d5e6f."}]},
  {"id": "demo-7a8b9c", "verdict": "change", "reason": "The record has no size.",
   "evidence": [{"record": "demo-7a8b9c", "field": "size", "value": null}],
   "operations": [{"op": "set", "field": "size", "from": null, "to": "s"}]}]}
```
````

Validation passes, with `records` `[{id: "demo-1a2b3c", verdict: "drop", operations:
{set: 0, note: 0, depend: 0, create: 0, drop: 1}}, {id: "demo-7a8b9c", verdict:
"change", operations: {set: 1, …}}]`. Had the quote read `Replaced by the export
command` and `to` been `"huge"`, it would list two problems: `demo-1a2b3c
evidence[0].quote: is not an exact substring of demo-1a2b3c's title, body or one note on
whole characters`
and `demo-7a8b9c operations[0].to: must be one of "xs", "s", "m", "l", "xl"; got
"huge"`.

`proposal.json` (sha256 `8dbc384c…`):

```json
{
  "schema": 1, "format": "curation-proposal/1", "attempt": "01KAZ3Q9V7M2P4R6T8W0Y2A4C6",
  "project": "demo", "request": {"ref": "demo-0f0f0f", "id": "req-454349e4…"},
  "inputDigest": "dd87959a…",
  "summary": "One record duplicates finished work; one needs sizing.",
  "records": [
    {"id": "demo-1a2b3c", "verdict": "drop", "revision": "ca978112…",
     "reason": "The export command already writes journal entries.",
     "evidence": [{"record": "demo-1a2b3c", "quote": "Superseded by the export command"},
                  {"record": "demo-4d5e6f", "field": "status", "value": "done"}],
     "operations": [{"op": "drop", "reason": "Done by demo-4d5e6f."}]},
    {"id": "demo-7a8b9c", "verdict": "change", "revision": "3e23e816…",
     "reason": "The record has no size.",
     "evidence": [{"record": "demo-7a8b9c", "field": "size", "value": null}],
     "operations": [{"op": "set", "field": "size", "from": null, "to": "s"}]}
  ]
}
```

The subject is `{kind: "document", attempt: "01KAZ3Q9V7M2P4R6T8W0Y2A4C6", format:
"curation-proposal/1", inputDigest: "dd87959a…", digest: "8dbc384c…"}`, and
`proposal.md` reads:

```markdown
# Proposal of band attempt 01KAZ3Q9V7M2P4R6T8W0Y2A4C6

Input sha256 `dd87959a…`; project demo; request demo-0f0f0f (req-454349e4…); format curation-proposal/1.

Summary: One record duplicates finished work; one needs sizing.

## demo-1a2b3c: drop

Revision `ca978112…`.

| | |
| --- | --- |
| reason | The export command already writes journal entries. |
| evidence | `demo-1a2b3c` quotes: Superseded by the export command |
| evidence | `demo-4d5e6f` status is "done" |
| drop | Done by demo-4d5e6f. |

## demo-7a8b9c: change

Revision `3e23e816…`.

| | |
| --- | --- |
| reason | The record has no size. |
| evidence | `demo-7a8b9c` size is null |
| set | size: null → "s" |
```

## Limits

- Both roles are no-secret loopback models, whose model API charge is zero; the kind's
  `usd` budgets are advisory, yet the policy still needs `ceilings.usd` and
  `review_ceilings.usd`, as for any pi reviewer.
- The worker's and reviewer's missing tools, the empty directories and the disabled
  context files are pi's gating: `advisory`, like every limit of a supervised attempt
  ([limits](policy.md#limits)). The endpoint is unauthenticated and callable outside the
  meter.
- Validation does not read the tracker after the freeze, so it cannot see a record that
  closed, a dependency cycle or a duplicate title; the person checks each record again
  before applying anything.

## Failures

A refusal before the claim exits 2 and writes nothing to the source; once the attempt
exists it ends `refused-at-start` and settles its reservation.

| Stage | Checks |
| --- | --- |
| Before an attempt exists | `option-unsupported` |
| Grant | `kind-not-granted`, `document-route-not-local`, `no-reviewer-of-another-family` |
| Grant, `document-revision/1` | `revision-not-granted` (no `[sources.tasks.revision.<kind>]` table), `question-route-not-granted` (the kind consults and the table has no `question_route`), `revision-budget-overflow` (the per-launch budgets, their two-round total or the table's totals are not safe integers), `revision-allowance-insufficient` (the table allows fewer launches, tokens or wall seconds than two rounds need) |
| Before the reservation, `document-revision/1` | `decision-support-unavailable` (the Tasks CLI lacks the inline decision flags of `park`, `decision answer --reply` or `decision withdraw --reason`), `question-route-unavailable` (the kind consults and `relay` is not on `PATH` or `relay inbox --help` fails) |
| Freeze | `curation-input-missing` (no block), `curation-input-invalid` (several blocks, an unclosed block, bad JSON, an unknown, missing or repeated key, an id rule, a count over the kind's, a record answered under another id or without a priority or created date), `curation-input-unreadable`, `curation-input-changed`, `curation-input-too-large` |
| Prompt fit | `worker-prompt-too-large`, `review-prompt-too-large` |
| Review (a failed review, `not-passed`) | `review evidence unreadable: …`, `review-prompt-too-large: …`, `review coverage stale`, and the [review failures](review.md#verdict) |
| Resolution | `decision-invalid` (a refused action on a document), `retry-unsupported`, `observation-unsupported`, `frozen-evidence-unavailable`, `review-evidence-invalid` |

`band resume` also reports `question-route-unavailable`, with `status: "error"` and exit
1, when it cannot find `relay`; the attempt keeps waiting.
[Resume and cancel exits](attempts.md#resume-and-cancel-exits) lists every status and exit
code of `band resume` and `band cancel`.

Known gaps: the recheck reads each record once more before the verdict, and nothing
after; the tracker guards only `note` and `attach` with an expected revision, so a later
application step could not compare and write without a race, and none exists.
