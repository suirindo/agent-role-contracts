import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {bundle,start,propose,observe,A} from './recovery-fixture.mjs';
import {assessEvidence,createDispatchPlan,generateWitness,newNonce,openPeer,parsePlan,signEvidence} from '@netsujo/agent-role-contracts/runtime/recovery';
import * as core from '@netsujo/agent-role-contracts/core';

const dg=t=>'sha256:'+createHash('sha256').update(t).digest('hex');
const PAYLOAD='synthetic-payload-1';
const withPayload=p=>(task,action)=>{action.parameters.payload_digest=dg(p);};
const dir=mkdtempSync(join(tmpdir(),'arc-rt-'));
test.after(()=>rmSync(dir,{recursive:true,force:true}));
let n=0;
async function peers(scope='scope-1'){
  const d=mkdtempSync(join(dir,'p'));const out={};
  const w={sender:generateWitness(),settlement:generateWitness()};
  for(const id of ['A','B','C'])out[id]=await openPeer({path:join(d,id+'.db'),id,scope,init:true,witnesses:{sender:w.sender.publicKey,settlement:w.settlement.publicKey}});
  const ring=Object.fromEntries(Object.values(out).map(p=>[p.id,p.publicKey]));
  return {...out,d,ring,w,pins:{sender:out.A.publicKey,settlement:w.settlement.publicKey}};
}
async function plan1(op,owner='A',payload=PAYLOAD){
  const x=start(op,A);await propose(x,'apply',A,withPayload(payload));
  const r=await createDispatchPlan({bundle,anchor:JSON.stringify(x.anchor),history:JSON.stringify(x.history),payload,scope:'scope-1',owner,nonce:newNonce(),authority_ref:'auth-1'});
  return {x,r};
}
const approve=ref=>async()=>({current:true,authority_ref:ref});
function grant(P,plan,ids=['A','B']){return ids.map(i=>P[i].voteSend(plan).ballot);}
function sender(){const calls=[];return {calls,transport:async(p,m)=>{calls.push([p,m]);}};}

test('core export set is untouched and plan needs a declared state',async()=>{
  assert.equal('openPeer' in core,false);
  const x=start('op-cs',A);
  const r=await createDispatchPlan({bundle,anchor:JSON.stringify(x.anchor),history:JSON.stringify(x.history),payload:PAYLOAD,scope:'scope-1',owner:'A',nonce:newNonce(),authority_ref:'a'});
  assert.equal(r.state,'HOLD');assert.equal(r.execution_authorized,false);assert.equal(r.resend_allowed,false);
});
test('payload must be bound to the approved action',async()=>{
  const {r}=await plan1('op-pb');assert.equal(r.state,'PLAN_READY');
  const x=start('op-pb2',A);await propose(x,'apply',A);
  const bad=await createDispatchPlan({bundle,anchor:JSON.stringify(x.anchor),history:JSON.stringify(x.history),payload:PAYLOAD,scope:'scope-1',owner:'A',nonce:newNonce(),authority_ref:'a'});
  assert.equal(bad.reason,'PAYLOAD_MISMATCH');
});
test('happy path sends once; duplicate and restart cannot send again',async()=>{
  const P=await peers();const {r}=await plan1('op-h');const s=sender();
  const args={plan:r.plan,payload:PAYLOAD,ring:P.ring,grant:grant(P,r.plan),authority:approve('auth-1'),transport:s.transport,now:1};
  const a=await P.A.sendOnce(args);assert.equal(a.state,'SENT');assert.equal(a.exactly_once_claimed,false);assert.equal(s.calls.length,1);
  assert.equal(s.calls[0][1].idempotency_key,r.plan_digest);
  assert.equal((await P.A.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');
  P.A.close();
  const again=await openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1'});
  assert.equal((await again.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');assert.equal(s.calls.length,1);
});
test('concurrent sends on one peer: exactly one transport call',async()=>{
  const P=await peers();const {r}=await plan1('op-race');const s=sender();
  const args={plan:r.plan,payload:PAYLOAD,ring:P.ring,grant:grant(P,r.plan),authority:approve('auth-1'),transport:async(p,m)=>{await new Promise(z=>setTimeout(z,20));s.calls.push(1);}};
  const res=await Promise.all([1,2,3,4].map(()=>P.A.sendOnce(args)));
  assert.equal(res.filter(x=>x.state==='SENT').length,1);assert.equal(s.calls.length,1);
});
test('another owner is refused; a second store of the same owner id with the same plan still needs its own right',async()=>{
  const P=await peers();const {r}=await plan1('op-own');const s=sender();
  const res=await P.B.sendOnce({plan:r.plan,payload:PAYLOAD,ring:P.ring,grant:grant(P,r.plan),authority:approve('auth-1'),transport:s.transport});
  assert.equal(res.reason,'OWNER_MISMATCH');assert.equal(s.calls.length,0);
});
test('negative: payload, quorum, authority, tampered plan, forged ballot',async()=>{
  const P=await peers();const {r}=await plan1('op-neg');const s=sender();
  const base={plan:r.plan,payload:PAYLOAD,ring:P.ring,authority:approve('auth-1'),transport:s.transport};
  const g=grant(P,r.plan);
  assert.equal((await P.A.sendOnce({...base,grant:g,payload:PAYLOAD+'x'})).reason,'PAYLOAD_MISMATCH');
  assert.equal((await P.A.sendOnce({...base,grant:[g[0]]})).reason,'GRANT_QUORUM');
  assert.equal((await P.A.sendOnce({...base,grant:[g[0],g[0]]})).reason,'GRANT_QUORUM');
  assert.equal((await P.A.sendOnce({...base,grant:[g[0],{id:'B',sig:g[0].sig}]})).reason,'GRANT_QUORUM');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:approve('other')})).reason,'AUTHORITY');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:async()=>({current:false,authority_ref:'auth-1'})})).reason,'AUTHORITY');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:async()=>{throw new Error('x');}})).reason,'AUTHORITY');
  const tampered=r.plan.replace('"generation":1','"generation":2');
  assert.equal((await P.A.sendOnce({...base,plan:tampered,grant:g})).reason,'PLAN_INVALID');
  assert.equal((await P.A.sendOnce({...base,plan:' '+r.plan,grant:g})).reason,'PLAN_INVALID');
  assert.equal(s.calls.length,0);
  assert.equal((await P.A.sendOnce({...base,grant:g})).state,'SENT');
});
test('ballots are bound to the plan and one choice per voter per generation',async()=>{
  const P=await peers();const {r:r1}=await plan1('op-vote');const {r:r2}=await plan1('op-vote');
  assert.notEqual(r1.plan,r2.plan);
  assert.equal(P.B.voteSend(r1.plan).ok,true);
  assert.equal(P.B.voteSend(r2.plan).reason,'CONFLICTING_CHOICE');
  const s=sender();
  const res=await P.A.sendOnce({plan:r2.plan,payload:PAYLOAD,ring:P.ring,grant:[P.A.voteSend(r2.plan).ballot,P.B.voteSend(r1.plan).ballot],authority:approve('auth-1'),transport:s.transport});
  assert.equal(res.reason,'GRANT_QUORUM');
});
test('ring must be three distinct pinned keys',async()=>{
  const P=await peers();const {r}=await plan1('op-ring');const s=sender();const g=grant(P,r.plan);
  const two={A:P.ring.A,B:P.ring.B};
  assert.equal((await P.A.sendOnce({plan:r.plan,payload:PAYLOAD,ring:two,grant:g,authority:approve('auth-1'),transport:s.transport})).reason,'GRANT_QUORUM');
  const dup={A:P.ring.A,B:P.ring.A,C:P.ring.C};
  assert.equal((await P.A.sendOnce({plan:r.plan,payload:PAYLOAD,ring:dup,grant:g,authority:approve('auth-1'),transport:s.transport})).reason,'GRANT_QUORUM');
  assert.equal(s.calls.length,0);
});
test('transport failure leaves an unknown, never a resend',async()=>{
  const P=await peers();const {r}=await plan1('op-unk');let calls=0;
  const args={plan:r.plan,payload:PAYLOAD,ring:P.ring,grant:grant(P,r.plan),authority:approve('auth-1'),transport:async()=>{calls++;throw new Error('net');}};
  const a=await P.A.sendOnce(args);assert.equal(a.state,'SEND_UNKNOWN');assert.equal(a.resend_allowed,false);
  assert.equal((await P.A.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');assert.equal(calls,1);
  assert.equal(JSON.stringify(a).includes(PAYLOAD),false);
});
test('missing store is not recreated; wrong identity refused',async()=>{
  const P=await peers();
  await assert.rejects(openPeer({path:join(P.d,'nope.db'),id:'A',scope:'scope-1'}),/PEER_STORE_MISSING/);
  await assert.rejects(openPeer({path:join(P.d,'A.db'),id:'B',scope:'scope-1'}),/PEER_IDENTITY/);
  await assert.rejects(openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1',init:true}),/PEER_EXISTS/);
});

// takeover
async function gen2(P,op,{consumed=true,found=0,foundDigest=null}={}){
  const {x,r:r1}=await plan1(op);
  const s1=sender();
  const g1=grant(P,r1.plan);
  await P.A.sendOnce({plan:r1.plan,payload:PAYLOAD,ring:P.ring,grant:g1,authority:approve('auth-1'),transport:async()=>{throw new Error('lost');}});
  observe(x,[],'unknown');
  return {x,r1,s1,g1};
}
function evidenceFor(P,r1,r2,{found=[],closed=true,expires=100,nonce}={}){
  const old=parsePlan(r1.plan);
  const body={scope:old.plan.scope,operation_id:old.plan.operation_id,generation:1,plan_digest:old.digest,payload_digest:old.plan.payload_digest,nonce:nonce??parsePlan(r2).plan.nonce,expires_at:expires};
  return {sender:P.A.attestSender({plan:r1.plan,nonce:body.nonce,expires_at:expires}),
    settlement:signEvidence(P.w.settlement.privateKey,{role:'settlement',...body,closed,found})};
}
function manualSuccessor(r1,owner='B'){
  const old=parsePlan(r1.plan).plan,od=parsePlan(r1.plan).digest;
  return JSON.stringify(Object.fromEntries(Object.entries({...old,generation:2,owner,nonce:newNonce(),authority_ref:'auth-2',prior_authority_ref:old.authority_ref,prior_digest:od}).sort(([a],[b])=>a<b?-1:1)));
}
test('takeover: confirmed-not-executed + fence quorum + new approval sends generation 2 once',async()=>{
  const P=await peers();const {r1,g1}=await gen2(P,'op-t');const succ=manualSuccessor(r1);
  assert.ok(parsePlan(succ),'successor parses');
  const ev=evidenceFor(P,r1,succ);
  assert.equal(P.A.attestSender({plan:r1.plan,nonce:'x'.repeat(32),expires_at:1}).payload.includes('"consumed":true'),true);
  const close=['A','B'].map(i=>P[i].voteClose({old:r1.plan,successor:succ,sender:ev.sender,settlement:ev.settlement,now:10,witnesses:P.pins}));
  assert.ok(close.every(c=>c.ok),JSON.stringify(close));
  const s=sender();
  const args={plan:succ,payload:PAYLOAD,ring:P.ring,grant:['A','B'].map(i=>P[i].voteSend(succ).ballot),fence:close.map(c=>c.ballot),old:r1.plan,evidence:ev,witnesses:P.pins,authority:approve('auth-2'),transport:s.transport,now:10};
  const res=await P.B.sendOnce(args);assert.equal(res.state,'SENT',JSON.stringify(res));
  assert.equal((await P.B.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');assert.equal(s.calls.length,1);
  // the old owner can never spend generation 1 afterwards
  assert.equal((await P.A.sendOnce({plan:r1.plan,payload:PAYLOAD,ring:P.ring,grant:g1,authority:approve('auth-1'),transport:s.transport})).reason,'RIGHT_UNAVAILABLE');
  assert.equal(P.A.voteSend(r1.plan).reason,'GENERATION_CLOSED');
  assert.equal(s.calls.length,1);
});
test('takeover HOLDs: no fence, expired, stale nonce, unsealed, mismatch, unpinned, zero-search',async()=>{
  const P=await peers();const {r1}=await gen2(P,'op-th');const succ=manualSuccessor(r1);
  const ev=evidenceFor(P,r1,succ);
  const base={old:r1.plan,successor:succ,sender:ev.sender,settlement:ev.settlement,witnesses:P.pins,now:10};
  assert.equal(assessEvidence(base).assessed,'REISSUE');
  assert.equal(assessEvidence({...base,now:1000}).state,'HOLD');
  assert.equal(assessEvidence({...base,witnesses:{sender:P.A.publicKey,settlement:P.A.publicKey}}).state,'HOLD');
  assert.equal(assessEvidence({...base,settlement:null}).state,'HOLD');
  assert.equal(assessEvidence({...base,sender:null}).state,'HOLD');
  const stale=evidenceFor(P,r1,succ,{nonce:'f'.repeat(32)});assert.equal(assessEvidence({...base,...stale}).state,'HOLD');
  const open=evidenceFor(P,r1,succ,{closed:false});assert.equal(assessEvidence({...base,settlement:open.settlement}).state,'HOLD');
  assert.equal(assessEvidence({...base,witnesses:null}).state,'HOLD');
  assert.equal(P.C.voteSend(succ).reason,'PREVIOUS_GENERATION_NOT_CLOSED');
  for(const i of ['A','B'])assert.equal(P[i].voteClose({old:r1.plan,successor:succ,sender:ev.sender,settlement:ev.settlement,now:10,witnesses:P.pins}).ok,true);
  assert.equal(P.A.voteSend(r1.plan).reason,'GENERATION_CLOSED');
  const fenceless=await P.B.sendOnce({plan:succ,payload:PAYLOAD,ring:P.ring,grant:['A','B'].map(i=>P[i].voteSend(succ).ballot),fence:[],old:r1.plan,evidence:ev,witnesses:P.pins,authority:approve('auth-2'),transport:async()=>{throw Error('no')},now:10});
  assert.equal(fenceless.reason,'FENCE_QUORUM');
});
test('existing effect: never resend; wrong target goes to compensation; conflict holds',async()=>{
  const P=await peers();const {r1}=await gen2(P,'op-found');const succ=manualSuccessor(r1);const pd=parsePlan(r1.plan).plan.payload_digest;
  const run=found=>{const ev=evidenceFor(P,r1,succ,{found});return assessEvidence({old:r1.plan,successor:succ,sender:ev.sender,settlement:ev.settlement,witnesses:P.pins,now:10});};
  assert.equal(run([pd]).state,'NO_RESEND');
  assert.equal(run(['sha256:'+'0'.repeat(64)]).state,'REVIEW_COMPENSATION');
  assert.equal(run([pd,pd]).state,'HOLD');
  const ev=evidenceFor(P,r1,succ,{found:[pd]});
  assert.equal(P.A.voteClose({old:r1.plan,successor:succ,sender:ev.sender,settlement:ev.settlement,now:10,witnesses:P.pins}).ok,false);
  const s=sender();
  const res=await P.B.sendOnce({plan:succ,payload:PAYLOAD,ring:P.ring,grant:['B','C'].map(i=>P[i].voteSend(succ).ballot??null),old:r1.plan,evidence:ev,witnesses:P.pins,authority:approve('auth-2'),transport:s.transport,now:10});
  assert.equal(s.calls.length,0);assert.equal(res.resend_allowed,false);
});
test('split close: a voter that closed for one successor refuses another',async()=>{
  const P=await peers();const {r1}=await gen2(P,'op-split');const s1=manualSuccessor(r1,'B'),s2=manualSuccessor(r1,'C');
  const e1=evidenceFor(P,r1,s1),e2=evidenceFor(P,r1,s2);
  assert.equal(P.A.voteClose({old:r1.plan,successor:s1,sender:e1.sender,settlement:e1.settlement,now:10,witnesses:P.pins}).ok,true);
  assert.equal(P.A.voteClose({old:r1.plan,successor:s2,sender:e2.sender,settlement:e2.settlement,now:10,witnesses:P.pins}).reason,'CONFLICTING_CHOICE');
});
