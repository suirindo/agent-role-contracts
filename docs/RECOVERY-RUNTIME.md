# Recovery runtime (optional, 1.1.0-rc.0 candidate)

`@netsujo/agent-role-contracts/runtime/recovery` is an optional Node-only subpath for embedding. It is not part of the root or `/core` exports. ARC never opens a network connection: the host injects the transport and a trusted authority callback. A recovery state, a valid report or a plan is never permission to execute. Nothing here claims exactly-once delivery. The guarantee is at most one transport call per consumed send right, and a HOLD whenever that cannot be shown.

`node:sqlite` is loaded only inside `openPeer`, so importing the module works on Node 22.5 and later. Opening a peer needs a Node build that has `node:sqlite`; otherwise it throws `SQLITE_UNAVAILABLE`.

## Flow

1. `createDispatchPlan` freezes one plan (canonical JSON) from G1 and `validateTaskRecovery`. Only `APPLY_DECLARED` (generation 1) or `RETRY_DECLARED` (generation 2, needs the previous plan) can yield a plan. The approved action must carry `parameters.payload_digest`, which ties the payload to the G1 subject digest. A wrong target (`REVIEW_COMPENSATION`) returns HOLD with reason `WRONG_EFFECT`: go to compensation review.
2. Two of three peers call `voteSend(plan)`. Each ballot is an Ed25519 signature over the scope, operation, generation, choice, plan digest and, for CLOSE, the named successor.
3. The owner peer calls `sendOnce({plan, declared, payload, grant, fence, old, evidence, authority, transport, clock})`. Immediately before sending it checks, in order: pinned trust anchors exist (`PIN_MISSING`); owner and payload digest; 2-of-3 verified ballots from the pinned ring; **the plan is recomputed with `createDispatchPlan` from `declared` (`{bundle, anchor, history}`, the real G1 history) and must be byte-identical (`PLAN_UNBOUND` otherwise; a hand-written plan is never accepted)**; for generation 2 the evidence and the CLOSE quorum; then the host `authority({plan_digest, authority_ref, operation_id, generation, target})` callback, which must return `{current:true, authority_ref, plan_digest}` equal to this plan (the current approval must name this plan, not only the same `authority_ref`). The payload digest and, for generation 2, the evidence expiry (by the host `clock()`) are checked again after that await. Then the right for (operation, generation) is consumed in one `BEGIN IMMEDIATE` transaction under `synchronous=FULL` (which also refuses if this peer holds its own CLOSE for that generation), and only then is `transport(payload, {operation_id, generation, idempotency_key, target})` called. A failed transport leaves `SEND_UNKNOWN`, never a resend. Between right consumption and transport completion the right is `attempting`; evidence taken then reports `SEND_IN_FLIGHT` and closure is refused.

**Host responsibility: recipient binding.** ARC cannot see where `transport` sends. The host must make the transport deliver only to the receiver that `plan.target` names and to nothing else, and must make the approval in `authority` cover that same recipient.

## Pinned trust anchors

After `openPeer({init:true})` the host calls `peer.pin({ring, settlement})` once on every peer. `ring` is exactly three distinct Ed25519 keys; the key under this peer's own id must be this peer's own `publicKey`; `settlement` is a fourth, independent key that is none of the ring keys. The pin is persisted, never overwritten (`PIN_CONFLICT`), and re-verified on every open. The sender evidence key is the old owner's pinned ring key. `ring`, `witnesses`, `pins` and `now` cannot be passed per operation (`ARG_REJECTED`). A peer without a pin, or a recreated store under the same peer name (new key, so the pin cannot be made), can neither send, vote nor attest, even when it is shown other peers' legitimate ballots.

## Peer identity and storage

One peer is one voter id (`A`, `B`, `C`), one Ed25519 key pair and one SQLite file on a **local disk used by that peer only**. Do not use network, synced or shared folders, and do not copy a store to another host. The store holds: `peer` (id, scope, key pair; file mode 0600), `votes` (primary key operation, generation, choice, so a voter has one SEND and one CLOSE per generation and cannot change either), `rights` (operation, generation, state). `openPeer({init:true})` creates the store; a normal open of a missing store fails with `PEER_STORE_MISSING` instead of recreating it, because a recreated store would forget spent rights. Back up and restore only the whole store, and treat a restored older copy as a lost-store event: do not resume sending from it.

## Takeover (generation 2)

Generation 2 is **manual**: closure, re-approval and the new plan are separate human-driven steps, and nothing continues automatically. A new generation is possible only when all of these hold; anything else is HOLD with no forced release.

- Real history: generation 1 was applied, its send right was consumed or closed, the retry was declared after the abort (`RETRY_DECLARED`), and the new plan comes from that history with the previous plan. The old plan's subject must be the true head grant (`anchor.grants[0]`). Target, scope, operation, payload and `prior_authority_ref` must match the old plan; the authority, nonce and subject digest must all differ from it (`PLAN_LINK` with `link_failures` otherwise; the right is unchanged).
- The old owner's peer attested closure (`attestSender`, which also tombstones that generation) with `right_state` (`closed`, `attempting`, `unknown` or `delivered`) and `consumed`, and the pinned settlement witness sealed its view with `closed:true` **and** `drained:true` (the old path is actually stopped and late deliveries are excluded; an empty search alone is not enough). Both are signed, unexpired by the host clock, bound to the old plan digest, operation, generation and payload digest, and carry the successor's nonce. Types are strict.
- Settlement found zero matches. One match means `NO_RESEND`; a different effect means `REVIEW_COMPENSATION`; several matches, or a delivered right with nothing found, mean HOLD.
- Two voters cast CLOSE naming exactly this successor. A voter can only CLOSE the digest it voted SEND for in that generation (`SEND_DIGEST_MISMATCH`), and SEND and CLOSE are checked and written in one transaction. A voter that closed for one successor refuses another (`CONFLICTING_CHOICE`); after CLOSE it refuses SEND for the old generation (`GENERATION_CLOSED`).
- Steps after `REISSUE_CONFIRMED`: obtain a fresh approval (new `authority_ref`), build the generation-2 plan, collect two CLOSE ballots, then two SEND ballots, then `sendOnce`. Only one retry generation exists.

## Results

`sendOnce` and the planners return a frozen object that leads with `state` and `reason`, then `resend_allowed` (always false, cannot be overridden), `next_action` (every reason has a specific one), and where relevant `missing`, `link_failures` and `send_right` (`NOT_CONSUMED`, `UNCHANGED`, `CONSUMED` or `SPENT_OR_CLOSED`). `exactly_once_claimed`, `execution_authorized` and `payload_disclosed` are always false. No payload or key material is returned. States: `PLAN_READY`, `SENT`, `SEND_UNKNOWN`, `NO_RESEND`, `REISSUE_CONFIRMED`, `REVIEW_COMPENSATION`, `HOLD`.

## Limits

The clock is a host function (`clock()` returning an integer); a missing or non-integer clock never passes. Distributed prerequisites ARC cannot verify (clock agreement, that peers really are independent hosts, that witnesses are honest, that the settlement witness cannot be bypassed by the receiver) are the host's to establish; when evidence is missing the answer is HOLD. Two lost stores or two compromised keys defeat the quorum. A store lost after a send but before readback is a HOLD, not a reissue.

## Try it

`node examples/recovery/runtime-demo.mjs` runs three peers in one process with a local file as the transport. For a real three-host test give each host its own empty local directory, run `openPeer({init:true, id, scope})` once, publish only each `publicKey`, build the same ring on every host and `pin` it with the settlement key. The tests in `tests/recovery-runtime.test.mjs` show restart, race, withdrawal, takeover and negative cases.
