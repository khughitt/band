# Front door for tests.
# Inner loop: `just test-one <runner args>` on the test at hand, `just test-fast`
# (affected-only) before committing. Full suite: `just test`.
# Gates compose mandatory hygiene and separately timed broad children. Hook targets
# measure mandatory work only; their old composite timing series is not comparable.
# Adoption: copy templates/githooks/ to .githooks/ and run
# `git config core.hooksPath .githooks`; append templates/gitignore to .gitignore so the
# fallback log directory `.tt/` is never committed; vendor ops bin/tt as tools/tt and ops
# bin/ops-check as tools/ops-check; vendor ops bin/ops-docs as tools/ops-docs and copy templates/identity.toml, templates/README.md, and templates/AGENTS.md (reference: ops docs/project-guides.md). The check command runs ops-check first: the shared
# hygiene checks (doc references exist, no Dropbox conflicted copies) in milliseconds.
# Executing children run through the vendored timing wrapper; compositions add no timer. The
# wrapper counts tests from stdout; if the runner reports on stderr (python unittest
# does), end that command with `2>&1`.
# Reference: ops docs/tooling.md.
# Recipe lines are not echoed: the wrapper records every command it runs, `tasks check`
# is silent when clean, and a clean commit should print nothing. `just --verbose` shows them.
set quiet
set positional-arguments

tt := "python3 tools/tt"

# The three commands, each written once. Recipes and hooks all run these, so a hook can
# never drift from the gate it is supposed to be. Avoid single quotes inside them.
# With no affected-only mechanism, set fast_cmd to the same command as test_cmd and say
# so here; the target must always exist and the report shows the gap as equal durations.
fast_cmd := "npx --no-install vitest run --changed --reporter=default --reporter=junit --outputFile.junit=\"${TT_JUNIT_DIR:?run through tt}/vitest.xml\""
test_cmd := "npx --no-install vitest run --reporter=default --reporter=junit --outputFile.junit=\"${TT_JUNIT_DIR:?run through tt}/vitest.xml\""
check_hygiene_cmd := "python3 tools/ops-check && python3 tools/ops-docs check && env -u GIT_INDEX_FILE tasks check"
check_code_cmd := "npx --no-install biome check . && npx --no-install tsc --noEmit"
ci_hygiene_cmd := "python3 tools/ops-check && python3 tools/ops-docs check"

# Staged paths that cannot change the code checks' verdict: a commit staging only these
# runs mandatory hygiene only. fnmatch globs, `*` crossing `/`. Narrow it
# when docs/ holds executable examples, fixtures, or anything a test reads; set it to
# "" to always run the full check.
docs_paths := "*.md docs/* tasks/*"

# Remote refs whose push makes CI run the full suite (test_cmd or its equivalent), as
# space-separated fnmatch globs: "refs/heads/main", or "refs/heads/*" when CI runs it on
# every branch push. fnmatch's * crosses /, so "refs/heads/*" matches what Actions
# writes as branches: ['**'] (or no branch filter); Actions' ['*'] skips feature/x.
# Leave "" when CI runs no full suite on push: a workflow that runs a subset, or only on
# a schedule or on pull requests, covers no ref. A push takes the shortened gate only
# when CI covers every ref in it.
ci_suite_refs := "refs/heads/*"

# The remote whose pushes CI runs for: a push to any other remote (a mirror, a fork)
# takes the full gate.
ci_remote := "origin"

# The fresh root Band was published from; history before it is private. Pushes must
# descend from it alone (scripts/lineage-guard.ts).
public_root := "5d2c5da3d9e9027af78b353f93834b24cb55f59e"

# Both push routes request the full suite: --changed cannot select committed changes.

# The runner with no selection of its own: `test-one` appends the caller's arguments,
# each one intact, and nothing else; do not end it with `2>&1` (the recipe does). Which
# forms work is the runner's business (pytest: a path, path::name, -k expr; vitest: a
# filename filter, -t "<name>"); name them in AGENTS.md under Gates.
# Per-test durations (tt version 6): tt exports TT_JUNIT_DIR, an empty directory per run.
# Add your runner's JUnit option to the commands you want measured, keeping the guard
# and its quotes, so a command run without tt stops before the runner starts:
#   pytest     --junitxml=\"${TT_JUNIT_DIR:?run through tt}/pytest.xml\"
#   vitest     --reporter=<current> --reporter=junit --outputFile.junit=\"${TT_JUNIT_DIR:?run through tt}/vitest.xml\"
#   node       --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=\"${TT_JUNIT_DIR:?run through tt}/node.xml\"
#   playwright PLAYWRIGHT_JUNIT_OUTPUT_FILE=\"${TT_JUNIT_DIR:?run through tt}/playwright.xml\" before the command, --reporter=<current>,junit
#   unittest   --durations 10 (printed; no JUnit writer)
# The \" are justfile string escapes. Reference: ops docs/test-execution-policy.md
one_cmd := "npx --no-install vitest run --reporter=default --reporter=junit --outputFile.junit=\"${TT_JUNIT_DIR:?run through tt}/vitest.xml\""

# What a fresh checkout or worktree needs before the suite can run: dependency installs
# (npm ci, uv sync) and any gitignored inputs the tests read, hydrated from the main
# checkout or a store. Idempotent; safe to rerun. The worktree convention runs it right
# after `git worktree add`, so a suite that fails before `just setup` is an unhydrated
# tree, not a bug. Recorded like the gates, because setup that recurs is a cost.
# Start with `just work-link` naming the directories this project generates
# (.venv, target; never node_modules), then install. In a Dropbox checkout,
# finish each install that creates a directory work-link does not cover
# (node_modules, caches) with the native ignore command on it, e.g.
# `npm ci && attr -s com.dropbox.ignored -V 1 node_modules`. Reapply after
# installation: package managers can replace the directory and lose its
# attribute. Build output (dist, build, .svelte-kit) is the same case: a build
# that removes its output directory ends by marking the new one, and one that
# can empty the directory instead keeps the attribute. Dots' dropbox-ignore-flux
# catches both kinds only every two hours. Use explicit, audited paths; never
# ignore source parents. Linux needs attr installed. Attribute failures must
# fail setup, not be swallowed.
# Install the lockfile dependencies and mark node_modules as Dropbox-ignored.
setup_cmd := "just work-link .worktrees && npm ci && attr -s com.dropbox.ignored -V 1 node_modules"

# Affected-only: the inner loop.
test-fast:
    {{tt}} test-fast -- sh -c '{{fast_cmd}}'

# One file, one test, or a filter, while working on it. Needs at least one argument;
# the whole suite is `test`. The sh -c string never holds the arguments, so quotes, $
# and globs in them reach the runner untouched. stderr is folded in because the
# arguments come last, so one_cmd cannot end with `2>&1` itself, and runners such as
# unittest print their summary there.
test-one +args:
    {{tt}} test-one -- sh -c '{{one_cmd}} "$@" 2>&1' test-one "$@"

# The full suite.
test:
    {{tt}} test -- sh -c '{{test_cmd}}'

# Deliberate full verification, with exactly one inner test record.
test-full:
    TT_FORCE=1 just test

check-hygiene:
    {{tt}} check-hygiene -- sh -c '{{check_hygiene_cmd}}'

check-code:
    {{tt}} check-code -- sh -c '{{check_code_cmd}}'

check: check-hygiene check-code

gate: check test

# Detached records are unavailable remotely; tasks remains a required test dependency.
ci-hygiene:
    {{tt}} ci-hygiene -- sh -c '{{ci_hygiene_cmd}}'

# Preserve JUnit before tt reads and removes its temporary directory, including failures.
ci-test: ci-hygiene check-code
    just --set test_cmd '{{test_cmd}}; result=$?; cp "$TT_JUNIT_DIR/vitest.xml" "${EVIDENCE_DIR:?}/vitest.xml"; copied=$?; if [ "$result" -ne 0 ]; then exit "$result"; fi; exit "$copied"' test

# A family home (one holding family.toml) also runs `python3 tools/ops-docs family check` in its pre-push.
# Regenerate identity regions in README.md and AGENTS.md, and the README status region,
# from identity.toml and the tracker. The only thing that edits those regions; `check`
# refuses a commit while they are out of date.
docs:
    {{tt}} docs -- python3 tools/ops-docs write

# Ask work-link to put the named generated directories (.venv, target; never
# node_modules) off the synced tree behind in-tree links. Absent command: this machine
# has no dotfiles, entries stay in-tree, exit 0. Present: its own exit status,
# so unavailable storage fails setup instead of rebuilding in-tree.
work-link *names:
    {{tt}} work-link -- sh -c 'if command -v work-link >/dev/null; then work-link --ensure {{names}}; fi'

# Make this checkout runnable. Run once after `git worktree add`; rerun after a
# dependency change.
setup:
    {{tt}} setup -- sh -c '{{setup_cmd}}'

# Hook timers cover mandatory work only; broad children make their own policy decision.
hook-pre-commit:
    {{tt}} hook-pre-commit -- sh -c '{{check_hygiene_cmd}}'
    just check-code

# What the pre-commit hook runs when every staged path is in docs_paths.
hook-pre-commit-docs:
    {{tt}} hook-pre-commit-docs -- sh -c '{{check_hygiene_cmd}}'

# Both push routes preserve the current fixed full test set.
hook-pre-push:
    node scripts/lineage-guard.ts {{public_root}}
    {{tt}} hook-pre-push -- sh -c '{{check_hygiene_cmd}}'
    just check-code test

# What the pre-push hook runs when CI runs the full suite for every pushed ref.
hook-pre-push-fast:
    node scripts/lineage-guard.ts {{public_root}}
    {{tt}} hook-pre-push-fast -- sh -c '{{check_hygiene_cmd}}'
    just check-code test

# Opt-in live smoke: one real attempt (spends money). BAND_SMOKE_MODEL=provider/model just smoke
smoke:
    {{tt}} smoke -- node scripts/smoke.ts
