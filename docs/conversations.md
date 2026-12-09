# Conversations

Type: protocol; document types 1. This covers one pi-durable conversation that asks a
person a question, stops, and continues when the answer arrives: the question document,
the turn a worker runs, the relay exchange, the envelope handoff, and the failures. The
protocol is currently unversioned. Participants: a controller that calls
`src/conversation/`, the worker it launches, [relay's inbox](https://github.com/khughitt/relay/blob/main/docs/questions.md),
and, for a governed conversation, the Autonomy envelope.

No standalone band command runs an unconstrained conversation yet: `band science-action`
drives governed scientific conversations below, and `curation-revision`
([proposals](proposals.md#revision-and-clarification)) reuses `band.question` and
`relayInbox` for a single task-backed clarification without keeping a Pi store open across
rounds. The caller is responsible for the authority and
spending limit of every turn it starts. A live model route needs a verified allowance
control first.

## Ownership

- The conversation's store holds the transcript and the `band.question` document, which
  is the only record of whether an answer was accepted.
- Relay owns the question's inbox state and the first valid answer.
- Autonomy owns each envelope's verdict, and the science ledger owns every effect. A
  turn that ended says nothing about either.
- Band keeps the conversation directory: `definition.json`, `events.jsonl`, `lock`, the
  imported `stores/<turn>/`, and for direct turns `turns/<turn>/` scratch.

## Definition

`createConversation` fixes the pi install, model, extensions, relay context and launch
before the first turn. An answer carries none of these, so it cannot change what a turn
may write, reach or spend.

| Launch | Runs | Model endpoint |
| --- | --- | --- |
| `direct` | the worker in its own scratch directory, unconfined | a loopback `http` URL and nothing else |
| `autonomy` | the worker as the actor of a fresh `autonomy run` with the declared tier, routes, model route, lease and deadline | the envelope's `VERIFIABLY_MODEL_URL` |

The worker sends a placeholder key in both. A conversation whose turns need governed
writes uses `autonomy`, and its extensions bring the science tools. An extension is an
absolute module whose default export takes `{ durable, Type }` and returns a pi-durable
extension.

## Turn

The controller writes one JSON line and the store's bytes to the worker's stdin, and
keeps stdin open. The line names any question relay closed since the store was
written, which the worker retires first. The worker lands the whole store in `$VERIFIABLY_SCRATCH/conversation`,
runs the request, prints one report line and exits. When stdin ends the worker exits at
once, so a dead controller leaves no worker. A direct extension's own children are its
responsibility. The envelope ends a governed one's.

| Request | Effect |
| --- | --- |
| `input` | Submits the content under its `requestId`. |
| `answer` | Settles the question, then submits the answer as `answer:<questionId>`. |
| `resume` | Finishes a run an earlier process left unfinished. |

The host never opens the store. It copies the two SQLite files out of scratch after the
worker has ended, and only regular, singly linked files. A turn whose scratch or store
has gone missing is refused, since the previous store would not know its effects. A governed store therefore
crosses the sandbox as stdin bytes and is opened only inside an envelope. The report is
an actor's claim, so every field is checked, and a changed provider session is refused.

## Question

`ask_question` takes a class (`clarification` or `authorization`) and one to four items
within relay's bounds. It commits the question to `band.question` and ends the run. It is
safe to replay: the tool task's ID finds a question it already asked. One question can be
open at a time. When another tool shares its round the run continues, and the question
stays open until the answer arrives.

| Settlement | When | Effect |
| --- | --- | --- |
| `accepted` | the question is open and the answer fits it | moved to history, then submitted |
| `replayed` | history holds the identical answer | resubmitted under the same request ID, which returns the first submission |
| `already-settled` | history holds a different answer | none |
| `unknown` | the question was never asked here | none |

An answer that does not fit its question fails the turn and leaves the question open.
An answer to an `authorization` question tells the model it grants no authority.

## Delivery

`publishQuestion` posts a detached question from `pi:<provider session id>`, which needs
a relay that accepts pi as an agent. The message is fixed when the question is asked, so
posting it twice is harmless. It expires after seven days.

`deliverAnswer` is one pass: it posts the open question if needed, reads the entry, and
returns `waiting`, `closed` (expired or withdrawn, with no turn), `delivered`, `rejected`,
`unfinished` (the turn reported no settlement) or `no-question`. `closed` also covers an
entry relay pruned. A first turn that died after asking shows `no-question` until a
`resume` turn reports its question. Each `unfinished` pass used a turn, so a caller that
polls decides whether to spend another.

The store is settled before relay's entry is taken. A crash before the turn's end is
recorded leaves the answer in relay, and the next pass finds it `replayed`. A crash after
it is completed by the next pass's `take`. One settled question starts no further turn.

## Failure

| State | Next operation |
| --- | --- |
| Another process holds the conversation | refuses |
| Turn started, controller died, worker still running | refuses |
| Direct turn without an end | imports its store and continues |
| Envelope opened, no verdict | refuses and names `autonomy run close <run-id>` |
| Envelope may have opened unrecorded | refuses until acknowledged: check autonomy's runs |
| Envelope verdict quarantined or unwired | refuses until acknowledged: reconcile with the source first |
| Scratch or store missing | refuses until acknowledged, then continues from the previous store |
| Autonomy refused before any run (exit 2) | may be retried |
| Submission ended `unanswered` | the answer stays settled; new input is needed |

`acknowledgeTurn` records a person's reason for the latest turn. It never releases a
running worker or a run without a verdict. A signal already aborted starts nothing. One
that arrives before autonomy reports its run leaves the unrecorded case above.

A deadline or cancellation sends SIGTERM to autonomy and waits 60 seconds for it to
close before SIGKILL. A direct worker is killed at once.

## Governed scientific conversations

`band science-action start DIR BRIEF.json` creates a private conversation with a host-generated UUID. The file contains a public `brief` and a `definition` with its pi installation, model, empty extensions, relay context and fixed Autonomy launch. Its `research` object names the campaign/member allowance, absolute read-only workflow directory, original expiry (Unix seconds) and output-token ceiling. The host supplies the allowance to Autonomy. The worker receives the public task, staged workflow bytes, model ceiling and authenticated Science handle. It can call next, run, assess, verify or belief. The Science endpoint validates all scientific inputs and captured bytes.

After each envelope closes, the controller imports the store and uses a model-free, network-isolated inspection process to read a private copy. The durable turn projection identifies new provider responses across conversations and their input submissions. The controller delivers that projection with `autonomy allowance record-turn`. A missing first report can still establish the provider session from that envelope's store. The `research-turn` and `research-receipt` events support exact redelivery after interruption.

`band science-action resume DIR` checks the bound provider session and authenticated, sealed history. A stranded mutating tool needs a unique match on its original invocation, command and input digest. The recovered outcome goes to the worker before generation resumes. An open question instead uses `band science-action deliver DIR RELAY` with the existing relay inbox. Expired authority and disputed effects stop the launch. SIGTERM latches during startup, aborts active conversation work, and lets the harness flush and close within the envelope's grace period.

Each science-action operation first asks [quiet-host launch admission](attempts.md#quiet-host-holds): a held operation prints `{state: "held", detail}` and exits 7 without touching the conversation, and an admitted or unknown one adds `launch` to its output and is left when the operation ends.

The science-action CLI forwards SIGTERM and SIGINT through the active turn’s abort signal. A worker stopped while it queues recovered Science outcomes closes its harness before scheduling more work.
