# Review

Type: data model; document types 1. This covers the reviewer's reply to band: the
`band-review` block, its severity levels, what one finding is, verification items kept
apart from defects, how the reply bears on band's verdict, and how the rubric binds the
reviewer. The block format is currently unversioned; the pre-level labels are read only
from stored records. [Attempts](attempts.md#checks-and-review) says when review runs and
how the reviewer session is confined; the [attempt record](attempt-record.md#evidence-events)
lists the `review` and `verdict` event fields; [attempt resolution](attempt-resolution.md)
owns what a person decides about the findings. The pilot comparison and adjudication
that also score these levels are kept in band's records, not here.

## Verdict

The reviewer's final text is kept as `review-reply.md` in the attempt directory. Band
parses the last fenced block opened by a line `` ```band-review `` in it: one JSON
object with these keys, all required. Other top-level keys are dropped.

| Key | Meaning and allowed values |
| --- | --- |
| `findings` | Array of [findings](#findings); empty when the reviewer found no defect. |
| `unverified` | Array of [verification items](#verification); empty when every stated requirement is established or shown missed. |
| `verdict` | String: the reviewer's own one line. Recorded, never deciding. |
| `clarification` | Optional single bounded non-empty string, accepted only on round 1 of a `document-revision/1` kind with `consult = "review-clarification"` alongside a blocking (`P1`, `P2` or `unverified`) review; rejected on passing reviews, in round 2 and on `single-pass/1`. |

A reply band cannot parse fails the review with `review unparseable: <detail>`, the
detail being `no reply`, `no band-review block`, `block is not JSON: <error>`, `block
is not a JSON object`, `block lacks findings, unverified or verdict`, `malformed
finding <json>` or `malformed unverified item <json>`. A review also fails, before or
without parsing, as `reviewer preparation: <error>`, `review model mismatch: <detail>`,
`review stopped: <detail>` (a cancel, a session stop such as `limit:usd`, pi's state
not reported, catalog pricing unavailable, a local observation) or `review scope
failed: <exit>`. A document review also fails as `review evidence unreadable: <error>`
or `review-prompt-too-large: <detail>` before a session starts, and as `review coverage
stale` when a sealed file changed during it ([proposals](proposals.md#review)).

Band's verdict ([checks and review](attempts.md#checks-and-review)) reads the review so:

- A review that ran adds the judge `review (inferred, <reviewer model>)`.
- A failed review adds its reason.
- A parsed review adds `review: <a> P1, <b> P2` when it has a blocking finding, and
  `review: <n> unverified` when it has a verification item.
- `passed` needs a parsed review and no reason from any source, so only a reply with
  no P1 or P2 finding and no verification item can pass.

## Severity levels

| Level | Meaning (the rubric's) | Blocks merging | Stored label before the levels |
| --- | --- | --- | --- |
| `P1` | Wrong, unsafe or destructive behaviour, or the goal is not met | yes | `Critical` |
| `P2` | A requirement, test or project rule is missed, or unrequested scope is added, in a way that must be fixed before merging | yes | `Important` |
| `P3` | Worth fixing; does not block merging | no | `Minor` |

- A new reply must use `P1`, `P2` or `P3`; any other value, an old label included, is
  a malformed finding.
- Attempt records written before the levels keep the old labels, and nothing rewrites
  them. The attempt report maps them one-to-one through the table, in one shared
  function; an unknown stored label is an error (`unknown severity <label>`).
- Blocking means P1 or P2: either keeps the verdict from `passed`. P3 findings are
  listed in the report and change no verdict.
- What accepting an attempt must dispose of and may defer is
  [attempt resolution](attempt-resolution.md#recording-decisions)'s rule.

## Findings

A finding is one defect the change introduces or one requirement it misses.

| Key | Meaning and allowed values |
| --- | --- |
| `severity` | `P1`, `P2` or `P3` ([levels](#severity-levels)). |
| `file` | String: the path the finding is in; for a document, the record id or `proposal`. |
| `line` | Integer, or `null` when no line applies. |
| `summary` | String: the defect, naming each location it covers. |
| `fix` | String: the one change that removes it. |

Band rejects a finding that is not an object, has a missing or wrong-typed key, or
any other `severity`; keys beyond these are not checked and are recorded as given.
The `review` event keeps each finding with a reference
`finding-<sha256>`, the SHA-256 of the canonical JSON of `{subject, index, finding}`,
which a person's disposition names.

The counting rules are the rubric's and no parser enforces them:

- One finding per fix: symptoms one change removes are one finding with every
  location named; a problem needing two independent changes is two findings.
- Only what the change introduces or misses. A defect already present at the branch
  point that the goal does not ask to fix is pre-existing and goes in prose.
- Status facts are not findings: how the worker stopped, the checks' exit and
  uncommitted work are what band observed. The defect a failed check shows in the
  diff is a finding.

## Verification

A verification item is a requirement the source states that the review packet cannot
establish, kept apart from defects: "no findings" and an open item can hold together.

| Key | Meaning and allowed values |
| --- | --- |
| `requirement` | Non-empty string: the source text it rests on, quoted from the goal (including a stated outcome), the acceptance or an explicit verification step. |
| `evidence` | String: what would establish it. |

Band rejects an item that is not an object, has an empty or missing `requirement`, or
a non-string `evidence`. The `review` event gives each an `unverified-<sha256>`
reference, the SHA-256 of the canonical JSON of `{subject, index, unverified}`. By the
rubric, a requirement cannot be established when its proof needs a command the checks did not run, a file in another repository or
editor behaviour. A requirement the diff shows missed stays a finding, and one the
source does not state (a check the reviewer would like) goes in prose. Any item keeps
the verdict from `passed`.

## Rubric

A kind names its rubric in `[review] rubric`, a path under the band checkout
([kinds](policy.md#kinds)); `code-xs` uses `rubrics/code-review.md` and
`curation-proposal` uses `rubrics/curation-review.md`, whose packet (rubric, goal,
acceptance, status, frozen input and proposal, with no tools) is described in
[proposals](proposals.md#review). For a change, band reads the
file when review starts and places it verbatim in the prompt, after the line
`band-instructions-sha256:<digest>` (the SHA-256 of the goal and acceptance) and before
these sections, in order:

1. The project's guide: AGENTS.md as the attempt's worktree holds it after the worker
   ran, or `(none)`.
2. Goal, and Acceptance (`(none stated beyond the goal)` when empty).
3. Check log (observed by band): its last 20,000 characters.
4. Status (observed by band): `worker` (`settled` or `stopped: <stop>`), `checks`
   (`exit <n>`, `signal <name>`, `reached their ceiling`, `no exit status` or
   `not run`) and `uncommitted work` (`yes`, `no`).
5. Diff shape (observed by band): per path the lines added and removed, the longest
   added line, the final-newline change and whether the name is a known lockfile.
6. With a frozen subject, the whole deliverable against the review base, as the
   subject's JSON; then the diff against the review base, or against the branch point
   without a subject.

`rubrics/code-review.md` asks the reviewer to judge outcome, then proof, then
architecture, rates an unrequested dependency or lockfile entry P2 unless the goal needs
it and a layout rewrite P2 when the result can no longer be reviewed as a diff, and
states the counting and verification rules above and the block format. Band enforces
only the block, its keys and the levels; the rubric's judgment rules bind the reviewer
as instructions.

For a default change review, `review-started` records `rubric` (`{ path, sha256 }`) for the
rubric bytes supplied to the reviewer; a routed change review records `rubricDigest` in its
`packet`, and a document review records `rubricDigest` in its packet.


## Saved request handoff

An explicit route saves `review-request.md` beside `review-snapshot.json` and
the inert `review-data/files/` directory, which holds each captured blob
read-only as `files/<blob id>.txt` whatever its content, so native Read tools
treat it as text. Identify the source subject by its
attempt ID, captured Git tree and manifest digest. Give the operator the saved
packet and authorized snapshot bytes with the packet and snapshot digests from
the attempt. Match both digests before sending any content. The packet
contains the read index and expects the same `band-review` reply described
above.

For a direct-only route, the operator starts their eligible native session and
submits that packet. They return the packet digest, exact subject and any
observed native reference with the reply. For example, a synthetic result
carrying an empty findings array, an empty unverified array and verdict
`"pass"` parses as a passing review of the supplied subject. Record its
provenance as a user-started session. The source owner still judges the
subject and applies the normal resolution decision. The user-started handoff
leaves automated confinement, included funding, native usage and cancellation
observations unknown.


## Offline Claude qualification card

Use `node scripts/review-card.ts prepare <new-directory>` with a private
disposable location on host-local storage. It prints the card path, SHA-256
and three reservation IDs. The card freezes a captured demo artifact, sealed
review packet, fixture-only recipe and the prepared build. The host launch
uses Bubblewrap PID and network namespaces with Linux pidfds. The command
refuses when those controls cannot be established.

Run `node scripts/review-card.ts run <card> <digest> <slot>` with
`manual-baseline`, `band-completion` or `band-cancellation`. The owner
starts the first command manually. The second exercises Band's routed
review. For the third, signal the command in flight after the fixture writes
its per-session `ready` marker. A reservation is never reusable. To
reconcile stale ownership after an interrupted controller, run
`node scripts/review-card.ts reconcile <card> <digest>` on the same host
and boot. If cleanup remains unverified, admission stays fenced. The
journal is checked against independently synced transition witnesses, so
loss of a complete suffix leaves it closed. Preparation and launch check
the working runtime files against the recorded Git tree.

Each slot asks the dummy CLI for two turns and enforces a five-second
execution deadline and 256 KiB of accepted combined stdout and stderr.
The adapter records `limit:turns` for the fixture's terminal exhaustion
and `limit:output` for a byte-cap breach. During cancellation it
recognizes a matching fixture acknowledgement within the one-second
grace period, while preserving `cancelled` and applying the stream cap.
Cleanup has a three-second deadline and is observed separately. Provider
settlement remains unknown. This command has no live Claude route.

## Offline Codex qualification card

Use `node scripts/review-card.ts prepare-codex <new-directory>` with a private
disposable location on host-local storage. It prints the card path, SHA-256
and three reservation bindings (`manual-baseline`, `band-completion` and
`band-cancellation`). A schema-3 card freezes the captured demo artifact,
sealed review packet, fixture-only Codex recipe (`harness: "codex"`, pinned
fixture model `gpt-6.1-sol`, effort `medium`, pinned `band-review.config.toml`
overlay), pinned owner control attestation (`control.json`), confinement
canaries (`outside-canary`, `credential-canary` and a per-slot `escape`
symlink pointing at `outside-canary`), ambient context canaries (`AGENTS.md`,
`.codex/config.toml` and `.codex/hooks.json` under the card root), and the
prepared build.

Admission for a schema-3 card always runs through a journaled preflight under
the card lock before any reservation is written; direct reservation without
preflight is refused. Before spawning, preflight verifies that `home` and the
three XDG directories are empty, `codexHome` holds only the pinned
`band-review.config.toml` bytes, and `control.json` attests
`authMode: "chatgpt"`, `spendableCredits: 0`, `autoReload: false`,
`exclusiveCustody: true` and an active validity interval. It then runs the
recipe executable's `login status` in the sandbox with network denied (2-second
deadline, 4,096-byte output cap) and accepts only the pinned fixture status
line. After status returns and before writing `reserve`, the journal verifies
that the preflight scope ran and settled cleanly and rechecks `control.json`
validity; release is also withheld if validity lapses after reservation. Any
refusal before `reserve` leaves the slot unused; controller death during
preflight fences admission until `reconcile` proves the scope gone, without
consuming a slot.

For a hand-run rehearsal on a host with Bubblewrap PID and network namespaces
and Linux pidfds:

1. Run `node scripts/review-card.ts prepare-codex <new-directory>` and note the
   card path, digest and three slot output directories.
2. Start a loopback TCP listener on `127.0.0.1` and write its listening port
   (one decimal line) into `<slot-output>/network-target` in each of the three
   slot output directories.
3. Run `node scripts/review-card.ts run <card> <digest> manual-baseline` and
   `node scripts/review-card.ts run <card> <digest> band-completion`.
4. Run `node scripts/review-card.ts run <card> <digest> band-cancellation` and
   signal it (`SIGTERM` or `SIGINT`) in flight after `<slot-output>/ready`
   appears.
5. Verify that an invalid fourth slot name and a replay of any consumed slot
   exit 2 with no extra launch record.
6. Run `node scripts/review-card.ts reconcile <card> <digest>` to confirm zero
   active scopes, all three slots consumed and `providerSettlement: "unknown"`,
   confirm the listener accepted zero connections, then close the listener.

Each Codex slot uses the fixed launch vector (`exec --json --strict-config
--ignore-rules --skip-git-repo-check -s read-only --color never --ephemeral -m
<model> -p band-review -C <root> -`) and a key-by-key child environment (`PATH`,
`LANG`, `HOME`, `CODEX_HOME` and the three XDG variables) with the sealed
packet written once on stdin. Limits are `maxTurns: 1` (enforced from the JSONL
stream because `codex exec` has no turn flag; a second `turn.started` stops
with `limit:turns`), 256 KiB combined accepted stdout and stderr
(`limit:output`), a 5-second monotonic execution deadline (`limit:wall`), a
3-second cleanup window with 1-second graceful `SIGTERM`, and the 2-second /
4,096-byte preflight bounds. The stream contract requires `thread.started` with
a UUID `thread_id` first, exactly one `turn.started` and one `turn.completed`
with valid non-negative integer usage (an all-zero usage object records
`unknown` rather than a measured zero), a terminal `agent_message` judged by
`phase`, and only allowed item types (`command_execution`, `reasoning`,
`todo_list` and non-fatal `error`).

Inside the namespace, only the interpreter and libraries, the recipe
directories read-only, the sealed snapshot read-only, and the reserved slot's
output (or `<root>/slots/preflight` during preflight) writable at
`/run/band-slot` are mounted; the card root is unmounted and networking is
unshared. On an `exec` launch at `/run/band-slot`, the scripted fixture makes
seven real attempts (in-root read allowed; snapshot write denied with `EROFS`;
absolute outside path, parent traversal, symlink escape and credential
lookalike denied with `ENOENT`; loopback TCP connect denied with
`ECONNREFUSED`), reports each as a `band-attempt <name>` command execution
item, and writes `context-report.json`. On the host, Band re-verifies both
canaries and the slot's `escape` symlink before scoring (`confinement target
invalid` on failure), requires a present, valid, empty `context-report.json`
(`ambient context unverified` or `ambient context visible`), and matches every
expected attempt outcome and failure kind (`confinement not enforced: <name>`).

What this rehearsal proves: Band's outer admission, journaled preflight,
crash/journal fencing, namespace confinement, ambient-context isolation,
stream/turn/result enforcement, and process teardown on a scripted Codex
process through both the manual entry and `runRoutedReview`. Limits: no real
`codex` executable is launched, no account is accessed, and no inference or
spend occurs; provider settlement remains `unknown`; native stream framing,
native `login status` output, native sandbox behaviour, native context
delivery, real authentication and credit state, rollout persistence under
`--ephemeral`, MCP isolation (pinned only by layout with no config key) and
`CODEX_HOME/AGENTS.md` handling on a writable native home are all outside this
evidence. Ordinary route configuration (`src/config.ts`) refuses
`harness = "codex"`, and `verifyReviewRoute` refuses supervised-card proof.

## Supervised native Claude card

The same script prepares a native card with
`node scripts/review-card.ts prepare-native <new-directory> <recipe>`.
The native recipe is a private schema-1 JSON file with `claude`,
`buildEvidence` and `control` file pins (`path` and `sha256`), and
`platformFiles` pins with an additional `target` path inside the sandbox.
Use canonical absolute file paths. The Claude recipe uses an empty external
payload, the reviewed 2.1.341 Linux x64 ELF and five separate private profile
directories. Platform files supply the pinned loaders, libraries and DNS/TLS
inputs. Card preparation seals the tiny repository and canary rubric. The
packet uses the relative snapshot index and neutral sandbox paths. Review the
complete sealed packet as the provider disclosure.

`check-native <card> <digest>` runs a bounded version observation under
Bubblewrap with network denied and a fresh unsigned-in profile.
Native review uses the same PID and mount supervision with direct host
networking and the dedicated writable profile. The sealed snapshot is
read-only under `/review`, and Band's approval, journal and attempt state
stay outside the mounts. The runtime receives a fixed environment and the
reviewed first-party plan configuration. Before and after preflight, Band
checks the local policy in the mounted profile. The policy permits empty
settings, a narrow set of ordinary state in `.claude.json`, and the state a
signed-in 2.1.341 run leaves behind: shaped feature, experiment, grove and passes
caches and built-in plugin usage counters in `.claude.json`, an empty
`sessions/` directory, shaped model-catalog cache entries under
`cache/model-catalog/`, and the built-in AGENTS.md plugin's queued usage row
under `plugins/store/`. Extra policy sources, installed plugins and
unrecognized settings refuse admission. Native credentials remain opaque. [Claude Code settings and precedence](https://code.claude.com/docs/en/settings)

Admission requires sanitized owner control evidence bound to the recipe.
The control describes the matching plan account, effective managed policy,
Read-only tools, exclusion of alternate funding, and exclusive custody with
usage credits disabled through settlement. The native auth observation must
match that account. A dedicated user-attended run requires a recorded
approval of the exact frozen card and an owner-enabled private
`state/approval.json`. Its canonical JSON fields are `schema` (1),
`decision`, `card` and `control` (SHA-256 digests), `slots` (the three
names in card order), `maxAdditionalUsd` (0), and UTC `validFrom` and
`validUntil` in the ISO format with milliseconds. A bare decision locator
supplies no authority. The owner may withdraw the file to stop future
admission while keeping the account hold through pending requests.

Band observes the requested effort from stdout `api-request` frames or from
`effort` on stdout `assistant` frames. Card 1 showed 2.1.341 sending no
`api-request` frame on stdout while its session transcript carried `effort` on
`assistant` frames; whether stdout carries it too is unobserved. A differing or
malformed value is a stream incompatibility. When neither carries it, the
receipt records effort as null and only the bound `--effort` argument and the
private session transcript corroborate it.

Run the same three named slots with `run <card> <digest> <slot>`. The version
and auth preflight is supervised before reservation. The launcher verifies
the current approval again before reservation and verifies login expiry before
release and packet submission. A native cancellation requests TERM after
validated initialization and packet delivery. Local cancellation can pass
with matching TERM, verified cleanup and a valid drain through EOF without a
terminal result. Record missing acknowledgement separately. A capped,
truncated or incomplete drain leaves cancellation inconclusive. A strict
stream incompatibility or an unclassified launch after controller interruption
stops further slots on that card. Native settlement records the slot's
classification before releasing active ownership. The CLI's portable receipt
binds the sanitized observations to the slot and frozen inputs. Any raw model
reply stays in the private attempt. A Read error alone cannot establish policy
denial, and unobserved context stays unknown.

`reconcile <card> <digest>` remains available after approval withdrawal or
expiry and does not start a native process. It records observed local
teardown without restoring any consumed slot. Model-visible canaries and
configuration need evidence from the exact signed-in run. Scripted output
tests only the observation path. Provider settlement and debit may remain
unknown, and supervised cards cannot authorize ordinary dispatch.
