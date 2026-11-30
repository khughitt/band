# Local models

Type: guide, data model; document types 1. This covers granting a worker or reviewer a
no-secret model on a loopback Ollama: the route, the policy entries, the qualification
file (`schema` 1, the only accepted version), the checks before and after each session,
usage and charges, the worker's stream diagnostics, and the supervised proof driver's
commands and card (`schema` 1); the `assistantUpdates` summary, the driver's JSON result
and `cleanup`'s output are currently unversioned. [Policy and grants](policy.md) owns
the loader rules for `credential = { mode = "none" }`, `local` and loopback providers;
[attempts](attempts.md) the protocol these checks sit in; the [attempt
record](attempt-record.md) the `local` snapshots and every event field. A local worker
does not make an attempt local-only: the reviewer must be of another family and may be
hosted and billed. A document kind is the exception: it admits only no-secret local
models, as worker and as reviewer ([proposals](proposals.md#kind-and-grant)). Nothing
here grants unattended execution, a persistent service or spending authority.

## Route and policy

pi calls an OpenAI-compatible endpoint; the one qualified backend is Ollama on literal
loopback. Another server, harness or transport is no fallback, and a changed model,
server setting, provider definition or pi version needs a new qualification and pin.
Grant the model with no secret, a pinned qualification and a pinned provider:

```toml
[[sources.tasks.workers]]
id = "ollama/qwen3:8b"
family = "qwen/qwen3"
subscription = false
credential = { mode = "none" }
local = { qualification_file = "~/.config/band/local/qualification.json", sha256 = "<hex>" }

[sources.tasks.providers.ollama]
file = "~/.config/band/providers/ollama.json"
sha256 = "<hex>"
```

The provider definition (the file `[sources.tasks.providers.ollama]` pins, for example
under `$XDG_CONFIG_HOME/band/providers/`, written in the policy as an absolute or `~/`
path) uses `apiKey = "ollama"` (pi's placeholder bearer; the server checks none), a
`baseUrl` of `http://127.0.0.1:<port>/v1` or `http://[::1]:<port>/v1` (a final slash
allowed) matched as written (`localhost` is refused), zero prices and explicit
`contextWindow` and `maxTokens`;
[providers](policy.md#providers) lists every rule. The output cap is the definition's
`maxTokens`: a kind has no per-response output field. The proof driver writes this
definition, with `id`, `contextWindow` and `maxTokens` from its card's `tuple`:

```json
{
  "baseUrl": "http://127.0.0.1:<port>/v1",
  "api": "openai-completions",
  "apiKey": "ollama",
  "compat": { "supportsDeveloperRole": false, "maxTokensField": "max_tokens" },
  "models": [{
    "id": "<model>", "reasoning": true, "contextWindow": <window>, "maxTokens": <cap>,
    "thinkingLevelMap": { "off": "none" },
    "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
  }]
}
```

## Qualification

A reviewed JSON assertion with hashed evidence, not an authenticated claim about a
server. The proof driver's native suite writes one with its evidence (the run's
`evidence/direct/` or `evidence/relay/`); it serves only once reviewed and pinned.
`readQualification` (`src/local.ts`) refuses a file over 1 MiB, not matching the
policy's digest, a symlink or not a regular file, unknown or missing fields at any
level, and an evidence file over 32 MiB, absolute, containing `..`, resolving outside
the qualification's directory, not a regular file (a FIFO without blocking), the
qualification itself, or hashing otherwise.

| Field | Meaning and allowed values |
| --- | --- |
| `schema` | `1` |
| `backend` | `"ollama"` |
| `provider`, `model` | pi provider id and native model id; `provider/model` must equal the policy id and `provider` the granted provider |
| `endpoint` | the definition's `baseUrl` (a final slash ignored) |
| `providerSha256` | the provider definition's pinned digest |
| `piVersion`, `ollamaVersion` | the versions the suite ran against; pi's must equal the running `pi --version` |
| `modelDigest`, `quantization` | manifest digest (64 lowercase hex) and quantization label |
| `contextWindow`, `maxTokens` | positive integers equal to the definition's; the window may not exceed `effectiveContext` |
| `effectiveContext` | the server's loaded context when qualified |
| `thinking` | non-empty list of pi thinking levels the suite covered |
| `tools` | list of pi tool names the suite covered; `[]` for a model qualified only for tool-less sessions, such as a document kind's roles |
| `parameters` | exact `/api/show` parameters text (may be empty) |
| `server` | `cloudDisabled: true`, `numParallel: 1`, `maxLoadedModels: 1`, `keepAlive: -1`, `flashAttention` (boolean), `kvCacheType` (string) |
| `usage` | `promptIncludesCache: true`, `cacheWrite: 0`, `abortedComplete: false` |
| `limitations` | `limits: "advisory"`, `backendStopNeedsObservation: true` |
| `evidence` | `instructions`, `outputLimit`, `usage`, `abort`, `processStop`, `serverLaunch`, and `tools` with exactly one proof per listed tool (`{}` when `tools` is empty); each `{ file, sha256, outcome: "passed" }`, `file` relative to the qualification |

The API cannot show server settings; they rest on the owned launch evidence, and the
report labels them qualified, not observed.

## Admission and runtime checks

Preflight checks each local role against the requests it will make before the claim:
the worker with its granted tools and thinking, the reviewer with `read`, `grep`, `find`,
`ls` at thinking `high`, so an `off`-only qualification refuses a local reviewer. For a
document kind both roles request no tools, so a qualification with `tools: []` serves,
and the reviewer still requests `high`. The
check re-reads both pins, then queries only the granted origin: `GET /api/version`,
`POST /api/show`, `GET /api/ps`, with no redirects, 2 MiB per response and 10 seconds
for the whole check. It never loads, pulls or generates. The same check runs again
after pi's own model selection, just before the prompt (adding pi's selected
`contextWindow`, `maxTokens`, `baseUrl` and thinking level); a failure stops pi with no
prompt sent. After a prompted session it runs once more, also after a cancel, under its
own deadline; a failure makes the verdict `not-passed`, even with no change. Local
sessions get `PI_OFFLINE=1`, which stops pi's catalog refresh, not the worker's network.

| Check | Cause | What to do |
| --- | --- | --- |
| `local-qualification` | a pin unreadable or mismatched; the qualification invalid; it names another model, provider, provider digest, endpoint, pi version or limits than the policy and definition; before the prompt, pi selected other limits, endpoint or thinking | fix the pin, or qualify the current tuple and pin the new file |
| `local-capability` | the requested thinking level or a tool is not in the qualification; `/api/show` lacks `completion`, `tools` (tools requested) or `thinking` (thinking not `off`) | request what was qualified, or qualify more |
| `local-endpoint` | a metadata request failed: not HTTP 200, redirected, over 2 MiB, not a JSON object, a malformed field, the 10-second deadline, a cancel, or any other error | start the server on the granted port |
| `local-identity` | the Ollama version differs; not exactly one loaded model matches; its digest, quantization or parameters differ | load exactly the qualified model on the qualified server |
| `local-context` | the loaded `context_length` is not a positive integer, is below the declared window, or differs from `effectiveContext` | load it with the qualified context |

Results go to `preflight.local`, `runtime-ended.local` and `review.local` ([local
endpoint snapshots](attempt-record.md#local-endpoint-snapshots)). Band never reloads or
retries; the checks detect what the same account could change, not an OS boundary.

## Usage and charges

Every session, local or hosted, records `usageComplete` and `assistantStopReason`.
`true` means valid final totals from a session that ended on its own (`settled` or
`limit:output`) with no aborted or errored turn; `false` means the totals are a lower
bound; `null` means no prompt was sent. A last assistant turn that ended `length`
becomes the stop `limit:output`; any `aborted` or `error` turn, even one pi retried,
makes the session `errored`; a stop already decided (a cancel, a ceiling) stands. Band
meters pi's cumulative `tokens.total`; under the qualified accounting
(`promptIncludesCache`, `input` plus `cacheRead` is the whole prompt) a cached prompt
counts again on every response. The report labels totals complete, a lower bound or
no prompt sent; an older event without `usageComplete` gets no completeness claim.

When a local role's observations held before and after its session, the report states
`local model API charges: zero`, which excludes electricity and hardware and does not
establish complete usage; a hosted reviewer keeps its catalog estimate. Limits stay
advisory ([limits](policy.md#limits)): a no-secret role's endpoint is unauthenticated,
callable outside the meter. Replay's and the pilot's metered readers refuse a no-secret
credential.

## Worker stream diagnostics

`runtime-ended.assistantUpdates` (worker only, *diagnostic*) counts pi events without
content: `promptedAt` (just before the prompt), `activeEndedAt` (the first closing
transition, or listener removal), `haltedAt` (the first effective halt, or null) and
`observationEndedAt` (listener removal), all UTC, and two phases, `active` (the prompted
session) and `afterHalt` (halt cleanup). Each phase has `count`, `firstAt` and `lastAt`
for `start`, `nonemptyText`, `textOther`, `thinking`, `toolcall`, `other`, `turnStart`,
`assistantMessageStart`, `assistantMessageEnd` and `turnEnd`; message starts and ends
count only for the assistant role. A halt is effective only when it decides the stop (a
stop already decided, or a wall stop after the session settled, is not); it sets
`haltedAt` and ends `active` at that instant. `active` counts only after the prompt and
before any stop or settlement, `afterHalt` only after an effective halt; events after
the session settled on its own count in neither. Null means no prompt was sent; an
absent field is unknown, not zero. The report shows both phases, including zeros, and
marks a malformed summary unreadable. The receipts establish neither prefill completion
nor decoded text.

## Proof driver

`scripts/local-attempt.ts` runs one bounded supervised local proof from a data-only card;
`scripts/local-proof.ts` holds its instruments (the observation relay, the backend log
parser, the native qualification suite and the rehearsal fixture). They are proof
equipment, not a gateway, and no hook runs them.

```sh
node scripts/local-attempt.ts rehearse --card <card.json>
node scripts/local-attempt.ts run --card <card.json> --approval-ref <recorded authority>
node scripts/local-attempt.ts cleanup --card <card.json>
```

- `rehearse` takes a `rehearsal` card and no approval reference and runs against the
  synthetic fixture (no inference). `run` takes a `live` card and `--approval-ref` naming
  recorded host-use and spending authority, logged first; it starts an isolated Ollama
  and calls the card's hosted reviewer only for a case whose worker settles and passes
  its checks. Each writes one run directory, prints a JSON result (`mode`, `outcome`
  `passed`, `failed` or `inconclusive`, `attemptIds`, `reportFile`, `manifestFile`,
  `cleanup`) and exits 0 only when the run passed and
  cleanup left nothing. `inconclusive` means a stop case observed no generation before
  its stop (or the wall stop's generation was not active at the deadline), so the stop
  proved nothing. Usage errors and a card of the other mode exit 2; an unreadable or
  invalid card exits 1. SIGINT or SIGTERM aborts and cleans up. A failed or
  inconclusive run is no permission to retry: a live run needs a new card.
- `cleanup` stops what runs under the card's `workDir` and mode left when their own
  cleanup recorded no success (a driver killed with SIGKILL): units by name, recorded
  band attempt units, and pids only while their start time matches; units only when the
  user manager answers. It prints `stopped`, `remainingUnits`, `remainingPids` and exits
  1 if anything remains. It does not find attempts band created that the killed driver
  never recorded: check the run's `projects/*/state/band/attempts/` and run `band recover`
  with `XDG_STATE_HOME` set to that `state` directory. Nor does it remove the copied
  `<bandRoot>/kinds/local-smoke.toml`, which stays until removed by hand.

The card is one JSON object; `readCard` refuses unknown or missing fields and re-hashes
every pin (`{ path, sha256 }`, absolute path) before use. The driver resolves
`sourceHome/.agents/bin/review-effort` and copies the executable into the run's
private HOME beside `harness-facts`. Before model work it checks that the private
copy runs and matches the declared source. The digest of the executed copy is
part of the common inputs compared with the rehearsal manifests. Historical
cards use the exact private source revision identified by their code pins.

For a full allocation, the relay requires the first worker request to carry the
qualified output cap. Pi can lower the requested cap when the initial prompt and
tools leave too little room in the model's context window. If `pilot.json` reports a
lower cap, check the card's global instructions and the rest of the startup context.
Use the same fitting inputs for the operational rehearsals and the live card. The
repository's real-Pi integration test uses fixture instructions and configuration.

| Field | Meaning and allowed values |
| --- | --- |
| `schema`, `task` | `1`, `"local-model-proof"` (the fixed identifier for this proof driver) |
| `mode` | `"rehearsal"` or `"live"`; must match the command |
| `allocation` | `"full"` (completion, active-cancel and wall stops, relay and direct suites) or `"wall-only"` (direct suite and the wall stop) |
| `workDir`, `bandRoot` | absolute: runs go to `<workDir>/<mode>/<run>/`; `bandRoot` is the band checkout whose code runs |
| `binaries` | pins `band`, `tasks`, `pi` (adds `installRoot`, `version` `x.y.z`), `ollama` (live; null in rehearsal) |
| `sourceHome`, `sourceConfigHome` | absolute; the global instructions, harness-facts and reviewer-effort executables, and tasks registry are provisioned from them |
| `ports` | distinct positive `direct` and `relay` ports |
| `kind` | pin of a kind named `local-smoke`, model `ollama/<tuple.model>`, thinking `off`, tools exactly `read`, `write`, `bash`, all three context layers, no worker dollar budget, no `review.models`, budgets equal to `worker`; copied to `<bandRoot>/kinds/local-smoke.toml` and removed by the run's own cleanup (not by the `cleanup` command) |
| `tuple` | `model`, `contextWindow`, `maxTokens`, `gpu` exactly `{ minLayers: 18, totalLayers: 37 }`, `sampler` exactly `{ temperature: 1, topP: 1, topK: 20 }`, `server` (as the qualification's), `modelStore` `{ dir, manifestSha256 }` (live; null in rehearsal) |
| `worker` | `tokens` equal to ceil(1.25 × 24 × (`contextWindow` − 4096)), `wallSeconds`, `checksWallSeconds` |
| `reviewer` | `id`, `family`, `credential` `{ env, file }` (live; null in rehearsal), `budget` exactly `{ usd: 0.25, tokens: 100000, wallSeconds: 900 }`, `provider` pin or null |
| `deadlines` | positive `readinessSeconds`, `preloadSeconds`, `completionSeconds`, `cleanupSeconds` |
| `code` | `tree`: SHA-256 over the tracked files under `src/`, `scripts/`, `bin/`, `rubrics/` and the package files of `bandRoot`; a changed tree needs a new card |
| `rehearsal` | live: pins `full` and `wallOnly` of passed rehearsal manifests of the same tree and common inputs; rehearsal: null |

Each run has 300 seconds (rehearsal), 2,940 (live `wall-only`) or 6,660 (live `full`),
with `cleanupSeconds` reserved inside it. The run directory holds `card.json`,
`events.jsonl` (phases and outcomes), `owned.json` (scope units `bandlp-<run>-…`, pids
with start times, band attempt ids), `server.log`, `policy.toml`, the provider
definitions, `evidence/direct/` and `evidence/relay/` (qualification and case evidence;
the relay's `pilot.json` and `relay.jsonl`), `common-inputs.json`, `sampler.json`, `placement.json`,
`wall-placement.json`, `completion-result.json`, one JSON per stop, `report.md` and
`manifest.json` (written last: the SHA-256 of every file except `home/`, `bin/` and
`projects/`, with the approval reference). A rehearsal proves integration only, never a
live tuple.
