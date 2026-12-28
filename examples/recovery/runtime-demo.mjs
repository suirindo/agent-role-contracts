// Synthetic, single-machine illustration of ./runtime/recovery. Three peers share one temp area here only
// for the demo. In a real deployment each peer has its own id, key and local disk (see docs/RECOVERY-RUNTIME.md).
// The "transport" below only appends to a local file: ARC never communicates, the host does.
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { describeTaskAction } from '@netsujo/agent-role-contracts/core';
import { createDispatchPlan, generateWitness, newNonce, openPeer } from '@netsujo/agent-role-contracts/runtime/recovery';

const load = name => readFileSync(new URL('../' + name + '.json', import.meta.url), 'utf8');
const payload = 'synthetic-payload';
const digest = 'sha256:' + createHash('sha256').update(payload).digest('hex');
const bundle = load('team'), task = JSON.parse(load('task'));
const target = task.inputs.scope, operation_id = 'runtime-example-1';
const action = { schema_version: '0.3', kind: 'apply', id: 'update', parameters: { operation_id, target, previous: 'origin', evidence: 'origin', revision: 0, payload_digest: digest } };
const { subject_digest } = await describeTaskAction(bundle, JSON.stringify(task), JSON.stringify(action));
const binding = { schema_version: '0.3', subject_digest, reviews: [{ subject_digest, role_id: 'reviewer', decision: 'pass' }], human_approval: { subject_digest, role_id: 'coordinator', decision: 'approved' } };
const anchor = { profile: 'recovery/0.1', operation_id, target, submitted: 0, baseline: 0, current: 0, witness: 'store', grants: [subject_digest] };
const history = [{ task, action, binding, phase: 'proposed' }];

const dir = mkdtempSync(join(tmpdir(), 'arc-runtime-demo-'));
const peers = {};
try {
  for (const id of ['A', 'B', 'C']) peers[id] = await openPeer({ path: join(dir, id + '.db'), id, scope: 'demo', init: true });
  const ring = Object.fromEntries(Object.values(peers).map(p => [p.id, p.publicKey]));
  const settlement = generateWitness();
  for (const id of ['A', 'B', 'C']) assert.equal(peers[id].pin({ ring, settlement: settlement.publicKey }).ok, true, 'pin');
  const declared = { bundle, anchor: JSON.stringify(anchor), history: JSON.stringify(history) };
  const made = await createDispatchPlan({ ...declared, payload, scope: 'demo', owner: 'A', nonce: newNonce(), authority_ref: 'approval-1' });
  assert.equal(made.state, 'PLAN_READY', 'plan: ' + made.reason);
  const ballots = ['A', 'B'].map(i => peers[i].voteSend(made.plan));
  assert.ok(ballots.every(b => b.ballot), 'both ballots obtained');
  const grant = ballots.map(b => b.ballot);
  // A real host asks its own approval system which plan was approved. It never echoes the plan it is asked about.
  const approved = { authority_ref: 'approval-1', plan_digest: made.plan_digest };
  const out = join(dir, 'sent.log');
  const args = { plan: made.plan, declared, payload, grant, clock: () => Math.floor(Date.now() / 1000), authority: async c => ({ current: c.plan_digest === approved.plan_digest, ...approved }),
    transport: async (body, meta) => appendFileSync(out, meta.idempotency_key + '\n') };
  const first = await peers.A.sendOnce(args), second = await peers.A.sendOnce(args);
  assert.equal(first.state, 'SENT');
  assert.equal(second.state, 'HOLD');
  const calls = readFileSync(out, 'utf8').trim().split('\n').length;
  assert.equal(calls, 1, 'exactly one effect');
  console.log(JSON.stringify({ first: [first.state, first.reason], second: [second.state, second.reason], transport_calls: calls }));
} finally {
  for (const p of Object.values(peers)) { try { p.close(); } catch { /* already closed */ } } // release files before removal (Windows)
  rmSync(dir, { recursive: true, force: true });
}
