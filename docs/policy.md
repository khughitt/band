# Policy and grants

Type: data model; document types 1. This covers band's policy file, the kind files that
request tools, models and budgets, the grant an attempt receives (the request
intersected with the policy), how each limit is marked, and what an attempt records of
its grant. It also covers the authority file of an attended artifact review, named review
routes, custom providers and credentials, how reviewer effort is chosen, and review and
execution capacity. Both TOML formats are currently unversioned: neither carries a version
field, and the loader rejects what the tables below say it rejects. The authority file is
currently unversioned too; the qualification evidence record of a named review route
accepts `schema` 1 only. [Attempts](attempts.md) describes when the grant is computed and checked; [local models](local-models.md) owns
the qualification file of a no-secret local model; [attempt resolution](attempt-resolution.md)
owns how review capacity is counted; [attended artifact review](artifact-review.md) owns
the exchange its authority file permits; [supervised cutover](supervised-cutover.md) is
the procedure that initializes admission. A policy grants; a kind only requests.

## Policy file

Band reads `$XDG_CONFIG_HOME/band/policy.toml`, or `$HOME/.config/band/policy.toml`
when `XDG_CONFIG_HOME` is unset; `policy.example.toml` is a starting copy. `band run`
and `band sweep` exit 2 when the file is missing. The SHA-256 of its bytes is the
policy digest. An attempt reads the policy when it starts and again before and after
its claim, and stops with `policy-changed` if the digest moved or the kind file no
longer parses to the same kind: before the claim it refuses (`refused-at-start`), after
it the attempt ends `interrupted` with exit 2. Unless this page says
otherwise, keys the loader does not name are ignored. A load failure names the file
and the field (`sources.tasks.workers[0].id "x" must be provider/model`).

Everything sits under `[sources.tasks]`:

| Key | Meaning and allowed values |
| --- | --- |
| `projects` | Required list of tasks project prefixes band may work in. |
| `document_kinds` | Optional list of document kind names granted; absent means none. See [Grants](#grants). |
| `revision.<kind>` | Optional per-kind operator ceiling table for `document-revision/1` kinds (`max_launches`, `tokens`, `wall_seconds` as positive safe integers, plus an optional `question_route`, a Relay route name of letters, digits, `_`, `:` and `-`); any other key is refused. The policy loads without the table, but a `document-revision/1` kind cannot run without its own (`revision-not-granted`), and one that consults also needs `question_route` (`question-route-not-granted`). |
| `tools` | Required list of pi tool names a kind may be granted. |
| `unattended` | Required; must be `false`. |
| `ceilings` | Required table: worker ceilings `usd`, `tokens`, `wall_seconds`, each finite and positive. The loader accepts any of them missing, but every kind requires `tokens` and `wall_seconds`, so without those two every attempt refuses `budget-not-granted`. |
| `review_ceilings` | Required table, same keys, for the reviewer session. A default or metered Pi reviewer needs all three (see [Grants](#grants)). |
| `checks.wall_seconds` | Required positive ceiling for each setup, baseline and checks run. |
| `dispatch.review_cap` | Required for supervised runs. Nonnegative integer count of attempts. See [Review capacity](#review-capacity). |
| `dispatch.admission` | Host-local capacity and namespace binding, required for supervised runs. See [Review capacity](#review-capacity). |
| `review_routes.<name>` | Optional pinned named review selection. See [Named review routes](#named-review-routes). |
| `review_disclosure` | Optional table: a configured route alias to a non-empty list of distinct prefixes from `projects`; anything else is refused at load. A route cannot be used for a project it does not list. See [Named review routes](#named-review-routes). |
| `workers`, `reviewers` | Required non-empty arrays of model tables (below). |
| `providers.<id>` | Optional custom pi providers; see [Providers](#providers). |
| `project_env.<project>` | Optional table of variables for that project's work environment: a string sets the value, `true` passes band's own value through when it is set. |

A model table:

| Key | Meaning and allowed values |
| --- | --- |
| `id` | Required pi `provider/model`; must contain `/`. The provider is one pi offers without extensions (`PI_LAUNCH_PROVIDERS` in `src/provider.ts`) or one granted under [`providers.<id>`](#providers). |
| `family` | Required non-empty string. The reviewer must be of another family than the worker. |
| `credential` | Required table; see [Credentials](#credentials). |
| `subscription` | Optional boolean, default `false`. `true` meters dollars without stopping at the ceiling; `true` is rejected on a no-secret model. |
| `local` | `{ qualification_file, sha256 }`, required on a no-secret model and rejected on any other. The file is absolute or starts with `~/`; `sha256` is 64 lowercase hex characters; no other keys. |

`project_env` names are checked when an attempt builds its work environment, not at
load: `HOME`, `SSH_AUTH_SOCK`, `GH_TOKEN`, `GITHUB_TOKEN` and names starting
`TASKS_`, `CLAUDE` or `CODEX_` refuse the attempt before its claim.

## Kinds

A task kind is `kinds/<name>.toml` in the band checkout, chosen by
`band run --kind` (default `code-xs`) or by a retry grant. Its `deliverable` says where
the result lives: `code-xs` is a `change` kind (a Git worktree, checks and a review of
the diff); `curation-proposal` and `curation-revision` are `document` kinds (reviewed
proposals in the attempt directory, [proposals](proposals.md)).
`kinds/artifact-review.toml` defines the attended Flows review's default
lead and is read by `band artifact-review`.

The loader refuses a key it does not know at the top level of a task kind
(`kind.<key>: unexpected field`) and in `[flow]`, `[team]` (a participant `[flow]` does not
bind), `[team.<name>]`, its `role` and `model`, and `[review]`. It ignores one in
`[team.<name>.budget]`, `[review.budget]`, `[input]` and `[checks]`, so a misspelled
optional key there goes unreported.

| Key | Meaning and allowed values |
| --- | --- |
| `name` | Required non-empty string; the action name resolution binds to. |
| `source`, `process`, `size` | Must be `"tasks"`, `"direct"` and `"xs"`. |
| `deliverable` | Required, no default: `"change"` or `"document"`. |
| `consult` | `"never"` on `single-pass/1`; `"never"` or `"review-clarification"` on `document-revision/1`. |
| `[flow]` | `procedure = "single-pass/1"` with `producer = "<participant>"`, or (document kinds only) `procedure = "document-revision/1"` with distinct `producer`, `reviewer` and `max_rounds = 2`. |
| `[team.<participant>]` | Named participant slots bound by `[flow]`. Each producing participant carries `[team.<name>.model]` (`provider`, `model`, `thinking`), `[team.<name>.budget]` (`usd`, `tokens`, `wall_seconds`) and, on document kinds only, `[team.<name>.role]` (`instructions`, inline so the kind digest covers it). On `document-revision/1`, the bound `reviewer` participant carries `[team.<name>.role]`, `[team.<name>.model]` (`models` preference list, empty for policy order) and `[team.<name>.budget]`. Top-level `[model]`, `[budget]` and `[role]` are rejected. |
| `context` | Change kinds: list drawn from `global`, `project`, `profile`; must include `project`, since pi always loads the repository's instructions. Refused on a document kind. |
| `tools` | Change kinds: required list of pi tool names requested for the worker. Refused on a document kind, which is granted none. |
| `format` | Document kinds: must be `"curation-proposal/1"`. Refused on a change kind. |
| `[input]` | Document kinds: `max_targets`, `max_records` (targets and context together), `max_bytes` (of the frozen input), each a required positive integer. Refused on a change kind. |
| `[review]` | `rubric`: path under the band checkout; on `single-pass/1`, also `models` (list of reviewer ids in preference order, empty for the policy's order) and `[review.budget]` (required, as participant `budget`). On `document-revision/1`, `models` and `budget` live under `[team.<reviewer>]` and are rejected on `[review]`. |
| `[checks]` | Change kinds: `wall_seconds`, a required positive request for each setup, baseline and checks run. Refused on a document kind. |
| `required` | Optional list from `model`, `tools`, `budget.usd`, `budget.tokens`, `budget.wallSeconds`. Default: the three budget entries. `model`, `tools`, `budget.tokens` and `budget.wallSeconds` are always required. |

## Attended artifact review

[Attended artifact review](artifact-review.md) runs under its own authority file.
The operator maintains `artifact-authority/<authorityRef>.json` alongside
Band's policy. The file is private to its owner. It records `attended: true`,
the specific `invocation`, `source` task and `dispatchKey`, and the SHA-256
`workDigest` of Band's canonical JSON for the frozen `work` object. It gives
an absolute UTC epoch-millisecond `deadlineMs`, total `launches` and
`concurrency` counts, `maxChargeMicros` in millionths of a US dollar, and
allowed route aliases in `routes`. An optional `assignment` pins the exact
`ref` and `level`. Only the trusted controller supplies the request and
uses this authority. A changed or missing authority revokes its admitted
attempt. The scripted fixtures have a zero cash bound.

## Grants

`band run` computes the grant from the kind, its command-line overrides and the
policy, in this order; each refusal ends the attempt `refused-at-start` with the check
named. The steps describe a `single-pass/1` kind with its default reviewer;
[`document-revision/1`](#document-revision-grants) and
[named review routes](#named-route-grants) depart from them as stated below.

1. The task's project is in `projects`, else `project-not-eligible`. A document kind
   must be listed in `document_kinds`, else `kind-not-granted`.
2. The worker is `--model`, or the kind's `provider/model`, and is listed in
   `workers`, else `model-not-granted`. Its thinking level is the kind's. For a document
   kind it must be a no-secret local model with a granted provider, and no review route
   may be named, else `document-route-not-local`.
3. Every kind tool is in the policy's `tools`, else `tools-not-granted`.
4. Each `--max-usd`, `--max-tokens` or `--max-wall-seconds` needs a policy ceiling for
   that dimension, else `budget-not-granted`. It lowers the kind's request, or supplies
   one the kind leaves out when the kind does not require it.
5. Per dimension, the grant is the lower of request and ceiling. A ceiling the kind
   does not request is granted as is; a dimension with no ceiling is left out. A
   required dimension with no request or no ceiling is `budget-not-granted`. Default and metered
   Pi reviewers require all three review dimensions. Checks get the lower of the two
   `wall_seconds`; a document kind is granted 0, since it runs none.
   Each ceiling below its request adds a narrowing (`budget.usd: requested 2, granted 1`).
6. The reviewer is the first of the kind's `review.models` (or of `reviewers`) that
   `reviewers` lists and whose family differs from the worker's, else
   `no-reviewer-of-another-family`. For a document kind only no-secret local reviewers
   with a granted provider are candidates; none is `document-route-not-local`.

A grant is never widened after this. A retry replays the grant's recorded constraints
through the current policy, which can narrow or refuse but cannot add a dimension or
pick another reviewer. A changed kind refuses with `retry-kind-changed`, a missing
one with `retry-kind-unavailable`, and constraints naming tools the kind lacks with
`retry-tools-changed`. A retry of a document kind refuses `retry-unsupported`.
`--base` and `--review` are requests about the source and the review, not part of the
grant; a document kind refuses them with `option-unsupported`.

### Document revision grants

A `document-revision/1` kind passes steps 1 to 5, with these differences:

- The review budget is the request of `[team.<reviewer>.budget]` under
  `review_ceilings`, all three dimensions required.
- The reviewer is chosen as in step 6 from `[team.<reviewer>.model]`'s `models` (or the
  policy's order), among no-secret local reviewers only.
- Then the kind's `revision.<kind>` table must exist (`revision-not-granted`) and, when
  the kind consults, name a `question_route` (`question-route-not-granted`).
- Two rounds of worker and reviewer must fit that table: four launches, and twice the sum
  of the two token budgets and of the two wall budgets
  (`revision-allowance-insufficient`; `revision-budget-overflow` when a figure is not a
  safe integer).

[Proposals](proposals.md#failures) lists these checks beside the kind's other refusals.

### Named route grants

`--review-route` replaces step 6. After the worker budget, and before the review and
checks budgets of step 5, it refuses:

- `review-route-not-granted`: the alias is unknown, `review_disclosure` does not list the
  project for it, or the kind's nonempty `review.models` omits its model.
- `no-reviewer-of-another-family`: the route's family is the worker's.

The budgets then follow, with these differences:

- An included-only route takes only token and wall budgets, both required. When the kind
  or the policy names a review `usd`, the grant drops it and adds the narrowing
  `review.usd: included-only, granted maximum additional USD 0`. A metered route requires
  all three dimensions.
- After both budgets, a Pi route needs a non-subscription Hyper reviewer with a held key
  and the same model and family in `reviewers`, else `review-route-not-granted`.

A retry of such a grant keeps the route. It refuses `review-route-pin-changed` when the
alias is gone or its entry changed, and `retry-constraints-changed` when the route's
model is not the recorded reviewer, a recorded budget or checks time exceeds the kind's,
or an included-only review recorded a `usd` budget.

## Named review routes

Each `[sources.tasks.review_routes.<name>]` entry declares exactly `harness`, `model`,
`family`, `funding`, `recipe_file`, `recipe_sha256`, `qualification_file` and
`qualification_sha256`. The recipe and qualification have absolute paths and
lowercase SHA-256 digests. Pi pairs `harness = "pi"` with `funding = "metered"`
and must match an existing non-subscription Hyper reviewer model and family.
Claude Code pairs `harness = "claude-code"` with `funding = "included-only"`
and uses an exact native model ID. Its route entry carries no API credential.

Before selection, grant full captured-tree disclosure in the
`[sources.tasks.review_disclosure]` table, mapping each configured route alias
to a nonempty list of eligible project prefixes. The grant covers unchanged
files, captured untracked files and the review packet. An omitted project
and route pair refuses before claim. [Named route grants](#named-route-grants) lists the
grant checks in order.

An explicit selection uses the exact route. A nonempty kind model list must
include its model, and the review family must differ from the worker family.
An included-only grant carries one session and a maximum additional charge of
USD 0, plus positive token and wall budgets. Any USD allowance narrows to zero
additional cash. The qualified route's pinned control must cover its wall
deadline, cleanup tail and pending provider requests. Tokens are advisory
for these routes. Hard token or numeric quota requirements refuse admission.

The runtime recipe pins a native ELF executable. An embedded build declares
an empty `payload`. A packaged Pi recipe declares one `{ path, sha256 }`
payload entry at the normalized absolute path of `package.json` beside the
source ELF. Both Pi recipes pin the standalone read extension separately.
Claude Code requires an empty payload. Band refuses scripts and other layouts.

The qualification's `evidenceRef` is the SHA-256 of the operator's record at
`evidence/<sha>.json` beside the qualification. The closed schema has
`schema: 1`, `harness`, `version`, `platform`, `executableSha256`,
`applicationPayload`, `buildRef` and `verificationRef`. The embedded layout
requires `applicationPayload: "embedded"`. The packaged Pi layout requires
`applicationPayload: "pi-package-json"` and `packageJsonSha256` matching the
recipe's lowercase SHA-256 payload pin. The build and verification references
identify the reviewed provenance and packaging evidence for the exact
distribution and its loading paths. Check a signed build or reproducible source
build and verify operation from a copy in a clean environment with the source
installation unavailable. Account for the host loader and libraries and Pi's
independent extension. Missing evidence or a mismatched build refuses.

Band copies the pinned files to private storage. For explicit Pi it seals
the install directory before version observation and checks its exact entries,
file identities, modes and digests before submission intent and again before
starting the scope. The Pi check compares the full trimmed version output.
Band bounds a packaged sidecar to 1 MiB and decodes it as strict UTF-8 JSON
before running Pi. Its version must equal the recipe version. When present,
`piConfig` must be an object whose `name` and `configDir` are either absent
or equal to `"pi"` and `".pi"`, respectively. The version check and RPC use
the checked copies with `PI_OFFLINE=1` to suppress startup network operations.
Explicit provider inference still follows the normal grant and prompt checks.

## Providers

`[sources.tasks.providers.<id>]` grants a custom pi provider, written into each
session's `models.json`. The loader rejects it unless all of these hold:

- `<id>` is not an id pi already owns (`anthropic`, `openai`, `zai`, … and the llama
  extension's `llama.cpp`: `PI_RESERVED_PROVIDERS` in `src/provider.ts`).
- `file` is absolute or starts with `~/`, and its bytes match `sha256`.
- Some worker or reviewer id starts with `<id>/`, every such model names the same
  `credential.env` (or all use `mode = "none"`), and the definition lists each model.
- The file is one JSON object with only `name`, `baseUrl`, `api`, `apiKey`, `headers`,
  `compat` and `models`; `api` is `"openai-completions"`; no string starts with `!`.
- With a held key, `baseUrl` is `https:` and `apiKey` is exactly `$ENV` or `${ENV}` for
  that credential; a header may carry `$` or a credential only as that reference.
- With `mode = "none"`, `baseUrl` is `http://127.0.0.1:<port>/v1` or
  `http://[::1]:<port>/v1` (a final slash allowed), `apiKey` is `"ollama"`, every cost
  is 0, and each granted model sets `contextWindow` and `maxTokens`; no header value may
  contain `$`, and no credential-bearing header (`authorization`, `proxy-authorization`, `cookie`,
  `x-api-key`, `api-key`, in any case) may be set.
- `models` is non-empty with unique `id`s. A model has only `id`, `name`, `reasoning`,
  `input` (`text`, `image`), `contextWindow` and `maxTokens` (positive integers),
  `thinkingLevelMap` (keys `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`),
  `cost` (required `input`, `output`, `cacheRead`, `cacheWrite`, finite and non-negative)
  and `compat`. `compat` keys and values are limited to those `src/provider.ts` lists.
  A `mode = "none"` model can also set `samplingParams` with `temperature` from 0 to 2
  and `top_p` from 0 to 1. Both values must be finite numbers. These are the only allowed
  sampling keys because Pi copies them directly into the request body.

A model on a built-in provider gets an empty `providers` table. A worker or reviewer on any
other provider without a grant is refused at load, at its `id` field. That includes
`llama.cpp`, which only pi's extension registers and band launches pi with `--no-extensions`.

## Credentials

`credential = { env = "NAME", file = "path" }` holds a key: preflight reads the file
(`~/` expanded), trims it, and refuses with `credential` when it is missing, unreadable
or empty, for the reviewer as for the worker. The key reaches only that role's session,
as `NAME`. The loader rejects `HOME`, `PATH`, `SSH_AUTH_SOCK`, `GH_TOKEN`,
`GITHUB_TOKEN`, `GH_CONFIG_DIR`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` and names
starting `TASKS_`, `CLAUDE`, `CODEX_` or `GIT_CONFIG_`.
Both explicit Pi layouts also refuse credential names starting `PI_` or
`BAND_` before staging.

`credential = { mode = "none" }` grants an unauthenticated loopback endpoint: no file
is read and no variable set. It takes no other keys and needs a granted custom provider
and a `local` qualification. [Local models](local-models.md) describes the checks such
a role passes before and after its session.

## Reviewer effort

After the granted reviewer and the rubric are known, Band consults the installed
`~/.agents/bin/review-effort` for the reviewed task, including on an authorized
retry. The helper owns eligibility and the single assignment note for the original
task. A valid assignment requests `medium` or `high` from Pi. Inactive, excluded
and unsupported routes request `high`, as does a valid high-only local pin. A
broken pin or failed lookup refuses the reviewer. Model, family, tools, grant
ceilings and the pinned provider and qualification still apply. Pi route enrollment
requires separate policy, qualification and rollout approval. A document kind's
reviewer never consults the helper: it requests `high` and records the lookup as
`not-applicable`.

## Limits

The worker session stops at its token ceiling (`limit:tokens`), its wall time
(`limit:wall`) and, when a dollar ceiling is granted and the catalog prices the model
above zero, its dollar ceiling (`limit:usd`). Zero prices or `subscription = true`
meter dollars without a stop. With a dollar ceiling granted and no subscription,
catalog pricing that pi reports malformed or not at all stops the session before its
prompt; a subscription session skips the pricing check. The reviewer has
the same stops under the review grant, which includes dollars except on an
included-only route. Setup, baseline and checks each stop at the checks wall time.

None of these is a boundary the worker cannot reach around. The `preflight` event
records each limit's mark from `src/limits.ts`:

| Limit | Mark |
| --- | --- |
| wall-clock time per scope | `advisory`: a timer in band's process |
| token ceiling, dollar ceiling | `advisory`: metered from pi's usage report; a held key, or an unauthenticated endpoint, can be used outside the meter |
| environment | `starting-state`: each child starts allowlisted |
| filesystem and network; git, gh and tasks speed bumps | `advisory`: pi acts with the account's permissions |
| processes started through a running process | `advisory` |
| confinement of setup, baseline and checks; reviewer isolation | `advisory` |
| user-file digests and the tasks/ diff check | `advisory`: detections after the fact |

The mark `enforced` exists for limits held outside the worker's reach; a supervised
attempt has none. A document kind's tool-less sessions are pi's own tool gating, and as
advisory as the rest.

## Review capacity

The review cap counts distinct attempt IDs across the current source-owned backlog
and outstanding review reservations. Execution occupies a separate pool. Each run
reserves one slot in each pool before probing. The execution ceiling leaves
`interactive_reserve` concurrent slots available outside this route. Lowering a
ceiling below current occupancy drains that pool by refusing new work. A missing
cap or unreadable history leaves admission unavailable. Sweep and resolution
inspection report their observed basis and headroom. If the configured journal is unreadable, the review count is a lower bound and its headroom is unknown. Recovery can release proven local execution while source reconciliation still reports an error and holds review.

`[sources.tasks.dispatch.admission]` accepts only these keys, and requires
`dispatch.review_cap` beside them:

| Key | Meaning and allowed values |
| --- | --- |
| `state_root` | Required canonical absolute path: the parent of Band's `attempts` directory. |
| `execution_cap` | Required nonnegative integer: concurrent attempts, the reserve included. |
| `interactive_reserve` | Required nonnegative integer, at most `execution_cap`: the slots kept outside this route. |
| `namespace` | Required: the 32 lowercase hexadecimal characters `band admission init` printed. Only that command loads a policy without it. |

[Supervised cutover](supervised-cutover.md) sets these keys and pins the namespace.

## What an attempt records

- `created`: the parsed kind and the overrides as `request`, and the `policyDigest`,
  which covers every pinned provider and qualification digest.
- `preflight`: the `grant` (worker and reviewer with id, family, credential `env` and
  `file` or `mode`, `subscription`, provider `{id, file, sha256}`, `local` reference;
  tools; `budget`; `reviewBudget`; `checksWallSeconds`; `narrowings`; `required`; and
  `procedure` with the fields below), or the grant check that refused. When preflight
  passes, also the `limits` marks, `policyDigest`, the checked facts and the pi version.
  Never a key.
- `reserved` repeats the full grant on `document-revision/1`.
- `runtime-started` and `review-started`: `usdEnforced` (whether the dollar stop is
  armed) and `providerConfig`, the identity of the session's `models.json` and
  `auth.json`. The [attempt record](attempt-record.md) lists the rest.

By procedure and review, the `grant` adds:

| Grant | Added fields |
| --- | --- |
| `single-pass/1` | `producer` (participant name), `producerRole` (its instructions, null on a change kind) |
| `document-revision/1` | `revision`: `maxRounds`, `consult`, `questionRoute` (null unless the kind consults), `producer` and `reviewer` (each `name`, `role`, `model`, `budget`), and `totals`: `launches` (4) against `maxLaunches`, `tokens` (two rounds) against `tokenCeiling`, and `minWallSeconds` (two rounds) against `wallSeconds` |
| a named route | `reviewRoute`: the alias as `name` and the `digest` of its policy entry |
| an included-only route | also `funding` (`sessions: 1`, `maxAdditionalUsd: 0`); its `reviewer` has only `id` and `family`, and its `reviewBudget` no `usd` |
