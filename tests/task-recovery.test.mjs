import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateTaskRecovery} from '@netsujo/agent-role-contracts/core';
import {start,check,propose,observe,A,B,bundle,SETTLED} from './recovery-fixture.mjs';

async function verify(x,state,reason) {
  const r=await check(x);
  assert.equal(r.state,state,JSON.stringify(r));
  if(reason)assert.equal(r.reason,reason);
  assert.equal(r.valid,!['INVALID','HOLD'].includes(state));
  for(const k of ['execution_authorized','runtime_enforcement','evidence_verified',
    'identity_verified','approval_verified','execution_verified','replay_protection_enforced'])
    assert.equal(r[k],false,k);
  return r;
}
async function fresh(target=A) {
  const x=start('update-1',target);
  await propose(x,'apply',target);
  return x;
}
test('normal completion and no executive authority',async()=>{
  const x=await fresh();
  await verify(x,'APPLY_DECLARED');
  observe(x,[A]);
  await verify(x,'CONSISTENT');
});
test('scope is generic: second document identifier',async()=>{
  const x=await fresh('docs/report.md');
  observe(x,['docs/report.md']);
  await verify(x,'CONSISTENT');
});
test('old approval cannot be replayed for another operation',async()=>{
  const x=await fresh(); x.anchor.operation_id='different';
  await verify(x,'INVALID','STEP_MISMATCH');
});
test('no rollback of a submitted step to proposed',async()=>{
  const x=await fresh(); x.anchor.submitted=1;
  await verify(x,'HOLD','DISPATCH_CONFLICT');
  x.history[0].phase='submitted';
  await verify(x,'HOLD','READBACK_REQUIRED');
});
test('aborted apply requires separate approval',async()=>{
  const x=await fresh();observe(x,[],'aborted');
  await verify(x,'REVIEW_RETRY');
  await propose(x,'retry',A);
  await verify(x,'RETRY_DECLARED');
  observe(x,[B]);await verify(x,'HOLD','RETRY_WRONG_EFFECT');
});
test('wrong effect, compensation, fresh approval, readback',async()=>{
  const x=await fresh();observe(x,[B]);
  await verify(x,'REVIEW_COMPENSATION');
  await propose(x,'compensate',B);
  await verify(x,'COMPENSATE_DECLARED');
  observe(x,[]);await verify(x,'REVIEW_RETRY');
  await propose(x,'retry',A);await verify(x,'RETRY_DECLARED');
  observe(x,[A]);await verify(x,'CONSISTENT');
});
test('zero effects without a settlement digest never open a retry',async()=>{
  const x=await fresh();observe(x,[],'aborted',null);delete x.history[0].observation.settlement_digest;
  assert.equal((await verify(x,'HOLD','SETTLEMENT_REQUIRED')).next_evidence,null);
  x.history[0].observation.settlement_digest='not-a-digest';await verify(x,'INVALID','RECOVERY_INPUT');
  const y=await fresh();observe(y,[B]);await propose(y,'compensate',B);observe(y,[]);
  await verify(y,'REVIEW_RETRY');
  delete y.history[1].observation.settlement_digest;await verify(y,'HOLD','SETTLEMENT_REQUIRED');
});
test('the settlement digest is part of what the retry approval binds to',async()=>{
  const x=await fresh();observe(x,[],'aborted',SETTLED);await propose(x,'retry',A);
  await verify(x,'RETRY_DECLARED');
  x.history[0].observation.settlement_digest='sha256:'+'6'.repeat(64);
  await verify(x,'INVALID','STEP_MISMATCH');
});
test('no retry before cleanup',async()=>{
  const x=await fresh();observe(x,[B]);await propose(x,'retry',A);
  await verify(x,'INVALID','STEP_MISMATCH');
});
test('cleanup requires exactly zero effects',async()=>{
  const x=await fresh();observe(x,[B]);await propose(x,'compensate',B);
  observe(x,[B]);await verify(x,'HOLD','CLEANUP_UNCONFIRMED');
});
test('replacing prior evidence invalidates next grant',async()=>{
  const x=await fresh();observe(x,[B]);await propose(x,'compensate',B);
  x.history[0].receipt={source:'rpc',subject_digest:x.anchor.grants[0],target:A};
  await verify(x,'INVALID','STEP_MISMATCH');
});
test('no second command after success',async()=>{
  const x=await fresh();observe(x,[A]);await propose(x,'retry',A);
  await verify(x,'INVALID','AFTER_COMPLETION');
});
test('wrong receipt cannot override a contradictory readback',async()=>{
  const x=await fresh();observe(x,[B]);
  x.history[0].receipt={source:'rpc',subject_digest:x.anchor.grants[0],target:A};
  assert.deepEqual((await verify(x,'REVIEW_COMPENSATION')).notices,['RECEIPT_CONFLICT']);
  x.history[0].receipt.source='store';await verify(x,'HOLD','RECEIPT_UNBOUND');
});
for(const [name,mutate,state] of [
 ['stale revision',x=>x.anchor.current++,'HOLD'],
 ['grant substitution',x=>x.anchor.grants[0]='sha256:'+'f'.repeat(64),'INVALID'],
 ['missing grant',x=>x.anchor.grants=[],'INVALID'],
 ['changed approved action',x=>x.history[0].action.parameters.target=B,'INVALID'],
 ['owner denied',x=>x.history[0].binding.human_approval.decision='denied','INVALID'],
 ['wrong trusted scope',x=>x.anchor.target=B,'INVALID'],
 ['wrong witness',x=>x.history[0].observation.source='other','HOLD'],
 ['foreign operation',x=>x.history[0].observation.operation_id='other','HOLD'],
 ['partial read',x=>x.history[0].observation.complete=false,'HOLD'],
 ['ambiguous count',x=>x.history[0].observation.targets=[A,A],'HOLD'],
 ['lost data',x=>x.history[0].observation.targets=[],'HOLD'],
 ['uncertain commit',x=>x.history[0].observation.status='unknown','HOLD'],
 ['unsupported field',x=>x.history[0].override=true,'INVALID'],
 ['missing observation',x=>delete x.history[0].observation,'HOLD'],
 ['wrong digest',x=>x.history[0].observation.subject_digest='sha256:'+'0'.repeat(64),'HOLD'],
 ['unsafe counter',x=>x.anchor.current=2**53,'INVALID']
])test(name,async()=>{const x=await fresh();observe(x,[A]);mutate(x);await verify(x,state);});
test('duplicate keys and nontext inputs are invalid',async()=>{
  const x=await fresh();
  for(const bad of ['{"x":1,"x":2}',{}]){
    const r=await validateTaskRecovery(bundle,bad,JSON.stringify(x.history));
    assert.equal(r.state,'INVALID');assert.equal(r.execution_authorized,false);
  }
});
test('size limit: otherwise valid JSON padded with whitespace past 1 MiB is refused for size',async()=>{
  const x=await fresh();
  const anchor=JSON.stringify(x.anchor),history=JSON.stringify(x.history);
  const base=await validateTaskRecovery(bundle,anchor,history);
  assert.equal(base.state,'APPLY_DECLARED'); // the unpadded input is valid
  const MAX=1048576;
  const pad=s=>s+' '.repeat(MAX+1-s.length);
  assert.doesNotThrow(()=>JSON.parse(pad(anchor))); // still valid JSON
  for(const [label,a,h] of [['anchor',pad(anchor),history],['history',anchor,pad(history)]]){
    const r=await validateTaskRecovery(bundle,a,h);
    assert.equal(r.state,'INVALID',label);assert.equal(r.reason,'RECOVERY_INPUT',label);
    assert.equal(r.execution_authorized,false,label);
    assert.deepEqual(r.errors.map(e=>e.code),['INPUT_TOO_LARGE'],label);
    assert.equal(r.errors[0].path,label);
  }
  // exactly at the limit is accepted (boundary is the size, not the whitespace)
  const exact=anchor+' '.repeat(MAX-anchor.length);
  assert.equal((await validateTaskRecovery(bundle,exact,history)).state,'APPLY_DECLARED');
});
test('invalid correction exposes no subsequent evidence token',async()=>{
  const x=await fresh();observe(x,[B]);await propose(x,'compensate',B);
  x.history[1].binding.human_approval.decision='denied';
  assert.equal((await verify(x,'INVALID')).next_evidence,null);
});
for(const [name,change] of [
  ['task id',t=>t.id='different'],
  ['business payload',(t,a)=>a.parameters.content='replacement']
])test('even a new grant must preserve '+name,async()=>{
  const x=await fresh();observe(x,[],'aborted');
  await propose(x,'retry',A,change);
  await verify(x,'INVALID','RETRY_INPUT_CHANGED');
});
test('a terminal abort and success receipt cannot justify a retry',async()=>{
  const x=await fresh();observe(x,[],'aborted');
  x.history[0].receipt={source:'rpc',subject_digest:x.anchor.grants[0],target:A};
  assert.equal((await verify(x,'HOLD','AMBIGUOUS_ABORT')).next_evidence,null);
});
test('a conflicting receipt prevents success even for the intended observed target',async()=>{
  const x=await fresh();observe(x,[A]);
  x.history[0].receipt={source:'rpc',subject_digest:x.anchor.grants[0],target:B};
  const r=await verify(x,'HOLD','CONFLICTING_SUCCESS');
  assert.deepEqual(r.notices,['RECEIPT_CONFLICT']);
  assert.equal(r.next_evidence,null);
});
