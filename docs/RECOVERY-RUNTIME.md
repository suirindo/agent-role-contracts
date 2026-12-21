# Recovery runtime (optional, 1.1.0-rc.0 candidate)

`@netsujo/agent-role-contracts/runtime/recovery` is an optional Node-only subpath for embedding. It is not part of the root or `/core` exports. ARC never opens a network connection: the host injects the transport and a trusted authority callback. A recovery state, a valid report or a plan is never permission to execute. Nothing here claims exactly-once delivery. The guarantee is at most one transport call per consumed send right, and a HOLD whenever that cannot be shown.

`node:sqlite` is loaded only inside `openPeer`, so importing the module works on Node 22.5 and later. Opening a peer needs a Node build that has `node:sqlite`; otherwise it throws `SQLITE_UNAVAILABLE`.

## Flow

1. `createDispatchPlan` freezes one plan (canonical JSON) from G1 and `validateTaskRecovery`. Only `APPLY_DECLARED` (generation 1) or `RETRY_DECLARED` (generation 2, needs the previous plan) can yield a plan. The approved action must carry `parameters.payload_digest`, which ties the payload to the G1 subject digest. A wrong target (`REVIEW_COMPENSATION`) returns HOLD with reason `WRONG_EFFECT`: go to compensation review.
2. Two of three peers call `voteSend(plan)`. Each ballot is an Ed25519 signature over the scope, operation, generation, choice, plan digest and, for CLOSE, the named successor.
3. The owner peer calls `sendOnce`. Immediately before sending it checks, in order: owner, payload digest against the plan, 2-of-3 verified ballots from a pinned ring of exactly three distinct Ed25519 keys, (generation 2 only) evidence and the CLOSE quorum, then the host `authority()` callback. The callback must return `{current:true, authority_ref}` equal to the frozen plan's `authority_ref`. The payload digest is checked again after that await. Then the right for (operation, generation) is consumed with one `BEGIN IMMEDIATE` transaction under `synchronous=FULL`, and only then is `transport(payload, {operation_id, generation, idempotency_key})` called. A failed transport leaves `SEND_UNKNOWN`, never a resend.

## Peer identity and storage

One peer is one voter id (`A`, `B`, `C`), one Ed25519 key pair and one SQLite file on a **local disk used by that peer only**. Do not use network, synced or shared folders, and do not copy a store to another host. The store holds: `peer` (id, scope, key pair; file mode 0600), `votes` (primary key operation, generation, choice, so a voter has one SEND and one CLOSE per generation and cannot change either), `rights` (operation, generation, state). `openPeer({init:true})` creates the store; a normal open of a missing store fails with `PEER_STORE_MISSING` instead of recreating it, because a recreated store would forget spent rights. Back up and restore only the whole store, and treat a restored older copy as a lost-store event: do not resume sending from it.

## Takeover (generation 2)

A new generation is possible only when all of these hold; anything else is HOLD with no forced release.

- The old owner's peer attested closure (`attestSender`, which also tombstones that generation so the old owner can never spend it later) and a separately pinned settlement witness sealed its view. Both attestations are signed, pinned by the host, unexpired, bound to the old plan digest, operation, generation and payload digest, and carry the successor's inquiry nonce. The two pinned keys must differ.
- Settlement found zero matching effects. A single match means `NO_RESEND`. A different effect means `REVIEW_COMPENSATION`. Several matches mean HOLD. Zero results from a witness that did not seal are not evidence.
- Two voters cast CLOSE for the old generation naming exactly this successor plan, and each voter's SEND vote for the successor requires its own earlier CLOSE. A voter that closed for one successor refuses another (`CONFLICTING_CHOICE`). After CLOSE a voter refuses SEND for the old generation (`GENERATION_CLOSED`).
- The successor plan carries a different `authority_ref` (fresh re-approval) and the previous plan digest. Only one retry generation exists.

## Results

`sendOnce` and the planners return a frozen object that leads with `state` and `reason`, then `resend_allowed` (always false), `next_action`, and where relevant `missing`. `exactly_once_claimed`, `execution_authorized` and `payload_disclosed` are always false. No payload or key material is returned. States: `PLAN_READY`, `SENT`, `SEND_UNKNOWN`, `NO_RESEND`, `REISSUE_CONFIRMED`, `REVIEW_COMPENSATION`, `HOLD`.

## Limits

Distributed prerequisites ARC cannot verify (clock agreement, that peers really are independent hosts, that witnesses are honest, that the settlement witness cannot be bypassed by the receiver) are the host's to establish; when evidence is missing the answer is HOLD. Two lost stores or two compromised keys defeat the quorum. A store lost after a send but before readback is a HOLD, not a reissue.

## Try it

`node examples/recovery/runtime-demo.mjs` runs three peers in one process with a local file as the transport. For a real three-host test give each host its own empty local directory, run `openPeer({init:true, id, scope})` once, publish only each `publicKey`, and build the same ring on every host. The tests in `tests/recovery-runtime.test.mjs` show restart, race, withdrawal, takeover and negative cases.
