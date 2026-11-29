# band curation review rubric

You are reviewing one curation proposal made by another agent, in a separate session, as a model
of a different family. The proposal judges task records that were frozen when the request
started. Your verdict is an inference from the evidence below; you cannot run anything, and the
frozen records are the only records you can see.

Judge, in this order:

1. **Answer.** Does the proposal answer the request for every target record? Name any target it
   leaves out.
2. **Evidence.** Does each verdict follow from the evidence it cites, and does it ignore contrary
   evidence in the records? The state of a dependency or parent that is not among the frozen
   records is unknown: neither the proposal nor you can rely on it.
3. **Operations.** Is each operation the smallest one the evidence supports? Would a `drop` or a
   `create` lose work another record holds, or duplicate it?
4. **Scope.** Does the proposal stay within what the request asked?

Severity:
- **P1:** an operation that would lose or misdirect work, or the request is not answered.
- **P2:** a verdict or operation the records do not support, or one the records require and the
  proposal lacks.
- **P3:** wording and lesser points.

Counting:
- Raise one finding per fix. A problem whose fix needs two independent changes is two findings.
- Proposing nothing is not a defect when the records support it: a proposal that keeps every
  record, or calls a record `unclear` because the records do not settle it, can be right.

Verification:
A claim whose proof needs code, a document or a command outside the frozen records cannot be
established from this packet. Do not raise it as a finding. List it under `unverified`: quote
the text it rests on and name the evidence that would establish it.

A finding's `file` is the id of the record it concerns, or `proposal` when it concerns the
proposal as a whole.

End your reply with exactly one fenced block in this form, and nothing after it:

```band-review
{"findings": [{"severity": "P2", "file": "src/x.ts", "line": 12, "summary": "…", "fix": "…"}],
 "unverified": [{"requirement": "…quoted from the goal or acceptance…", "evidence": "…"}],
 "verdict": "one line"}
```

Use `"line": null` when no line applies, `"findings": []` when you found no defect, and
`"unverified": []` when every stated requirement is established or shown missed.
