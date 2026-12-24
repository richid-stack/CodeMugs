# change-proposal

**Status:** In progress · Phase 4 Intelligence, step 9c first part ([ADR 0053](../../docs/architecture/decisions/0053-checking-a-change-before-it-is-applied.md)). The proposal core is written and tested with a scripted provider. It has been run against two free-tier models on the demo shop only, by the by-hand fix evaluation ([ADR 0057](../../docs/architecture/decisions/0057-running-a-models-fixes-live-in-the-sandbox.md)); nothing else calls it. It applies nothing: a change is tried on a copy of the demo shop by the harness in [`tests/demo-incidents`](../../tests/demo-incidents/README.md) ([ADR 0054](../../docs/architecture/decisions/0054-verifying-a-proposed-change-by-experiment.md)). A change that passes the check is well formed and inside its scope; it is not known to fix anything.

Turns a diagnosis into a small proposed change, as exact edits, and refuses anything that is out of bounds before a later step applies it. The model proposes; the platform checks.

## Interface

```ts
import { proposeChange } from "@codemugs/change-proposal";

const proposal = await proposeChange(
  gateway, // a model gateway: the policy, the budget and the providers are its
  { organisationId, taskId }, // from the caller's authority, never from a request body
  {
    finding: { detector: "duplicate-orders", details: { customerId: "c-17", orders: 2 } },
    diagnosis: {
      file: "src/orders.ts", // must be one of the files shown
      explanation, // the earlier step's words: untrusted text
      dataClass: "customer_communications", // the most restricted class that explanation was derived from
    },
    files: [{ path: "src/orders.ts", content }], // chosen by the caller
    alsoChange: [], // optional: more files that may be changed; never a test, config or dependency
  },
);
// proposal.verdict: "proposed" | "not_proposed"
// proposal.reason: null | "model_declined" | "protected_file" | "no_edits" | "too_large" | "unknown_file"
//   | "protected_path" | "out_of_scope" | "unchanged" | "not_found" | "ambiguous" | "overlapping"
//   | "no_change" | "unrelated_to_diagnosis"
// proposal.edit: the first edit that was refused (from 0), when the reason is about one
// proposal.edits: [{ file, find, replace }], as the model gave them (only for a change)
// proposal.files: [{ path, content }]: the files as they would be (only those that change)
// proposal.summary / proposal.declined: the model's words, untrusted
// proposal.given: how many edits the model gave
// proposal.usage: { provider, model, inputTokens, outputTokens, costMicros, redactions } | null (not asked)
```

## What the check does

- Every edit's `find` is matched **exactly**, against the file **as it was shown**, and must be in it **once** (every place that it can start counts). No two edits to a file overlap, so the order does not matter.
- **All or nothing**: one refused edit refuses the proposal.
- Only the diagnosed file may be changed, and files that the caller adds from those shown. **Never** a test, a fixture, a pipeline, a dependency list, a lock file, a tool's configuration, a dot file or a file that is not source code, whatever the caller says (`isProtectedPath`).
- The diagnosed file must come out different from how it went in. At most 5 edits, 2,000 characters on a side and 6,000 together.
- The diagnosis is a claim and not an order: `cannot_propose` is a good answer.

## Rules that hold

- The instructions are the platform's and hold nothing of the input; the finding, the diagnosis, the list of files and the files are **data** (invariant 2). A customer's message is not taken.
- It applies nothing and runs nothing (invariants 5 and 8). Verification by experiment, in the sandbox, is the next part.
- Errors are short codes that name no path, file or text (invariant 3).
