# Experimental recovery evidence for one effect

**Applies to 1.1.0-rc.0 only.** npm `next` is planned but not yet published, and stable 1.0.x has neither `validateTaskRecovery` nor `examples/recovery/demo.mjs`. Run the demo from the root of this candidate's source tree with `node examples/recovery/demo.mjs`. Only after publication, in a new empty project: `npm install --ignore-scripts --save-exact @netsujo/agent-role-contracts@1.1.0-rc.0`, then `node node_modules/@netsujo/agent-role-contracts/examples/recovery/demo.mjs`.

An offline declaration check for a single, reversible unit of work. A document change and a project update can both use an operation ID, a scoped target, a receipt and an authoritative read-back. Each operation starts without a recorded effect. The provider records a monotonically increasing revision per operation, including terminal aborts. This profile is unsuitable for multi-target writes, partial reversals and domains that cannot identify a single logical effect.

```js
import {validateTaskRecovery} from '@netsujo/agent-role-contracts/core';
const report = await validateTaskRecovery(bundleJson, anchorJson, historyJson);
console.log(report.state, report.reason, report.path, report.notices);
```

All arguments are bounded JSON strings. See the included examples/recovery/demo.mjs for a minimal producer. Keep the anchor separate from the untrusted history. Use independent authenticated sources for the current assignment, active approvals, dispatch log and final store observations. Freeze the original bundle or fall back to manual review when policy changes. The checker has no external I/O or trusted clock.

**Never use valid as permission to write.** It describes a well-formed, assessable record and can be true when the effect is wrong. The caller must enforce current authorization, revocation, concurrency, deduplication, idempotence and rollback or compensation.

|State|Meaning and caller responsibility|
|---|---|
|INVALID|Malformed record, invalid G1 binding, changed intent or illegal order. Reject.|
|HOLD|Unresolved or conflicting evidence. Do not send or retry. Obtain an authoritative current record.|
|APPLY_DECLARED, COMPENSATE_DECLARED, RETRY_DECLARED|Proposed step matches supplied approval and context. External authorization is still required.|
|REVIEW_COMPENSATION|A different target was recorded. Quarantine and request an independently authorized, safe correction. Check notices for a conflicting receipt.|
|REVIEW_RETRY|A terminal abort or completed cleanup records zero effects. Seek a fresh grant for the same work.|
|CONSISTENT|The input reports one intended effect. The core cannot authenticate the report or establish real execution.|

## Inputs

- Supply a G1 bundle with human approval required. The anchor contains profile recovery/0.1, operation_id, target, baseline revision, current revision, witness ID, submitted count and grants. Grants are ordered, unique G1 subject digests for the presented steps. Baseline and current must refer to the same operation. Use a separately read current head. Submitted counts the steps whose send may have started, observed ones included. Your dispatcher needs its own durable record committed before transport; derive the count from that record afterwards. With ./runtime/recovery this record is the consumed send right, and its results return the value as submitted. Do not raise the count before calling its sendOnce.
- History contains one to three records. Each carries task, action and binding, validated again via G1. Phase is proposed, submitted or observed. Action kind follows apply, optionally compensate, then optionally retry. A successful apply ends history. No blind retry or second recovery cycle. Compensation needs its own scoped task for the actual wrong target. Retry must preserve the original task and business parameters. Action ID identifies the step.
- Action parameters include operation_id, target, revision, previous and evidence. The first step uses origin for both links. Later steps use the preceding subject digest and next_evidence from the preceding review state. This digest covers the canonical profile, witness, observation and receipt. The grant issuer must verify that evidence before binding it. Revision is the expected version before the command. Task inputs.scope must equal the exact target. Fields revision, previous and evidence are reserved for the protocol.
- An optional receipt names subject_digest, source and target. A complete observation identifies operation_id, subject_digest, source, complete, status, revision and targets. Targets lists the remaining effect for this operation, including repeated IDs if duplicated. Use committed, aborted or unknown. Missing responses alone never constitute proof of abort. An observation that leaves zero effects (an abort, or a completed cleanup) must carry settlement_digest, the digest of the independent evidence for that zero; otherwise the state is HOLD with SETTLEMENT_REQUIRED. The core checks only that the digest is present and that the retry approval binds to it. It never sees the evidence. The store revision must advance exactly once per resolved attempt. Aborts require explicit terminal evidence, no targets and no contradictory success receipt. An observed wrong effect can prompt review despite a misleading receipt. Any inconsistent cleanup or second wrong write stops recovery.
- The source labels distinguish evidence channels by declaration only. Matching labels between receipt and witness are rejected. An assertion under a different name is not proof of independence. A forged or stale anchor and witness can fool a declaration validator. Real provider controls remain mandatory. A hash is not a signature.

An optional runtime gate that consumes these declared states is described in [RECOVERY-RUNTIME.md](RECOVERY-RUNTIME.md). The declaration check itself still executes nothing.
