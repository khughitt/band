# Supervised cutover

Type: guide; document types 1. This covers how an operator enables supervised runs on one
host: quiescing writers, initializing the admission journal with `band admission init`,
pinning its namespace, rolling back, repairing the journal, and what each refusal of that
command means. [Policy and grants](policy.md#review-capacity) defines the admission keys
and capacity; the [attempt record](attempt-record.md#admission-and-claim-events) describes
the journal; [attempts](attempts.md) the runs it admits; [sweep](sweep.md#review-capacity)
the admission it reports.

## Procedure

1. Quiesce all Band writers using the local attempt store. Finish recovery of
   interrupted historical attempts and verify their source and artifact history.
   Use one operator-controlled canonical state directory, attempt store and policy
   on one host. Preserve a verified copy together with the corresponding records.
2. Configure `review_cap` and the `[sources.tasks.dispatch.admission]` table.
   Set `state_root` to the absolute canonical parent of Band's `attempts` directory
   under its XDG state home. Supply nonnegative integer `execution_cap` and
   `interactive_reserve` in concurrent attempts. See `policy.example.toml`.
3. With the initial namespace field omitted, run `band admission init`. It checks
   the opening history, creates the journal and prints a namespace receipt. Pin
   that exact value as `namespace` in the admission table. Preserve the lock,
   journal and attempt evidence together. A missing pinned namespace requires
   restoring verified state. Copying the store to another root or inode invalidates
   the binding.
4. Use a native Tasks writer that supports `start --claim-fence-v1` and synchronous
   Git publication of the exact authored task record. Check that `tasks` resolves
   to the intended executable. Inspect `band sweep` and `band resolve inspect`
   before the first separately authorized run.

## Rollback and limits

For rollback, quiesce writers again and reconcile all holds and source effects
under the qualified writer. Preserve the namespace and execution history.
Keep older Band writers away from the shared allowance while any hold or effect
is unresolved. The tested boundary is local process death on Linux. Physical
power loss, coordinated multi-host allocation, metered balances, nested
reservations and unattended dispatch require separate enforcement and evidence.

## Journal repair

Recovery preserves the original bytes before repairing a recognized torn journal header or restoring a missing final newline on a complete, checksummed transition. A longer fragment with an unverifiable payload requires operator inspection.

## When `band admission init` refuses

On success the command prints `{"namespace", "reviewIds"}` and exits 0. A refusal prints
`{"check": "admission-init", "detail"}` and exits 2. These are the usual starts of `detail`:

| `detail` starts with | Meaning and what to do |
| --- | --- |
| the policy file's path | The policy did not load; correct the field it names. |
| `admission-unconfigured` | The admission table is missing; complete step 2. |
| `admission-root` | `state_root` is not the parent of the attempt store, or a path is not canonical; correct `state_root` or the state directory. |
| `admission-history` | An attempt is unfinished or unverifiable, the opening review count is unknown, or the attempt store is missing beside a pinned namespace or journal; finish recovery (step 1) or restore the store. |
| `admission-stale` | The attempt history or the journal changed during the check; quiesce the writers and run it again. |
| `admission-invalid: Error: unsafe file or directory` | The named path is not a regular file or directory of the expected kind, is not owned by you, or is writable by group or others; correct its owner or mode, then run it again. |
| `admission-invalid`, otherwise | The pinned namespace has no journal, or a journal already exists and is incomplete, altered, moved, or bound to another namespace, other limits or another opening history. A store is initialized once: keep a namespace that already works, and otherwise restore the verified state. |
| `admission-unavailable` | The journal could not be read, parsed or created; the rest of `detail` is the underlying error. If the policy pins no namespace and `admission/journal.jsonl` is missing or empty, an earlier first initialization failed before issuing one: remove that `admission` directory and run it again. Otherwise restore the verified state. |

Repeating the command prints the same namespace while the attempt store, the attempts
awaiting review and the admission settings are unchanged.
