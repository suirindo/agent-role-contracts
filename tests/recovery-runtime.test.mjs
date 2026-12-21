import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{mkdtempSync,rmSync,existsSync,writeFileSync,readdirSync,renameSync,symlinkSync,statSync,readFileSync,chmodSync,unlinkSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {generateKeyPairSync} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {bundle,start,propose,observe,A} from './recovery-fixture.mjs';
import {assessEvidence,createDispatchPlan,generateWitness,newNonce,openPeer as openPeerRaw,parsePlan,signEvidence} from '@netsujo/agent-role-contracts/runtime/recovery';
import * as core from '@netsujo/agent-role-contracts/core';
import {canonical} from '../src/schema.mjs';
import {parseJsonRejectDuplicateKeys} from '../src/strict-json.mjs';
import {read,MAX_INPUT_BYTES} from '../src/validation.mjs';
import schemas from '../src/schemas.core.generated.mjs';
import {scenarios,makeScenario} from '../examples/cross-domain/scenarios.mjs';

const HAS_SQLITE=await import('node:sqlite').then(()=>true,()=>false);
// Tests that open a real peer need node:sqlite. Without it they are explicitly skipped, never silently passed.
const sq=(name,a,b)=>{
  const [opts,fn]=typeof a==='function'?[{},a]:[a,b]; // (name,fn) or (name,opts,fn); the function is always passed on
  if(typeof fn!=='function')throw new TypeError('sq: test function missing for '+name);
  const skip=!HAS_SQLITE?'node:sqlite unavailable on this Node build':opts.skip||false;
  return test(name,{...opts,skip},fn);
};
const dg=t=>'sha256:'+createHash('sha256').update(t).digest('hex');
const PAYLOAD='synthetic-payload-1';
const withPayload=p=>(task,action)=>{action.parameters.payload_digest=dg(p);};
const dir=mkdtempSync(join(tmpdir(),'arc-rt-'));
// Every peer a test opens is tracked and closed before the directory is removed (Windows cannot unlink open files).
const openPeers=new Set();
async function openPeer(o){
  const p=await openPeerRaw(o);
  const w=Object.freeze({...p,close(){openPeers.delete(w);p.close();}});
  openPeers.add(w);return w;
}
test.after(()=>{for(const p of [...openPeers])p.close();rmSync(dir,{recursive:true,force:true});});
const clock=(t=10)=>()=>t;
async function peers(scope='scope-1',{pin=true}={}){
  const d=mkdtempSync(join(dir,'p'));const out={};
  const settlement=generateWitness();
  for(const id of ['A','B','C'])out[id]=await openPeer({path:join(d,id+'.db'),id,scope,init:true});
  const ring=Object.fromEntries(Object.values(out).map(p=>[p.id,p.publicKey]));
  if(pin)for(const id of ['A','B','C'])assert.equal(out[id].pin({ring,settlement:settlement.publicKey}).ok,true);
  return {...out,d,ring,settlement,scope};
}
const declared=x=>({bundle,anchor:JSON.stringify(x.anchor),history:JSON.stringify(x.history)});
async function plan1(op,{owner='A',payload=PAYLOAD,ref='auth-1'}={}){
  const x=start(op,A);await propose(x,'apply',A,withPayload(payload));
  const r=await createDispatchPlan({...declared(x),payload,scope:'scope-1',owner,nonce:newNonce(),authority_ref:ref});
  return {x,r};
}
const approve=(ref,digest)=>async c=>({current:true,authority_ref:ref,plan_digest:digest??c.plan_digest});
const grant=(P,plan,ids=['A','B'])=>ids.map(i=>P[i].voteSend(plan).ballot);
const sender=()=>{const calls=[];return {calls,transport:async(p,m)=>{calls.push([p,m]);}};};

test('core export set is untouched and plan needs a declared state',async()=>{
  assert.equal('openPeer' in core,false);
  const x=start('op-cs',A);
  const r=await createDispatchPlan({...declared(x),payload:PAYLOAD,scope:'scope-1',owner:'A',nonce:newNonce(),authority_ref:'a'});
  assert.equal(r.state,'HOLD');assert.equal(r.execution_authorized,false);assert.equal(r.resend_allowed,false);
});
test('payload must be bound to the approved action; PLAN_READY has its own next step',async()=>{
  const {r}=await plan1('op-pb');assert.equal(r.state,'PLAN_READY');
  assert.match(r.next_action,/not permission/);assert.equal(r.resend_allowed,false);
  const x=start('op-pb2',A);await propose(x,'apply',A);
  const bad=await createDispatchPlan({...declared(x),payload:PAYLOAD,scope:'scope-1',owner:'A',nonce:newNonce(),authority_ref:'a'});
  assert.equal(bad.reason,'PAYLOAD_MISMATCH');
});
sq('happy path sends once; duplicate and restart cannot send again; pin survives restart',async()=>{
  const P=await peers();const {x,r}=await plan1('op-h');const s=sender();
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),transport:s.transport};
  const a=await P.A.sendOnce(args);assert.equal(a.state,'SENT');assert.equal(a.exactly_once_claimed,false);assert.equal(s.calls.length,1);
  assert.equal(s.calls[0][1].idempotency_key,r.plan_digest);
  assert.equal((await P.A.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');
  P.A.close();
  const again=await openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1'});
  assert.equal((await again.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');assert.equal(s.calls.length,1);
});
sq('concurrent sends on one peer: exactly one transport call',async()=>{
  const P=await peers();const {x,r}=await plan1('op-race');const s=sender();
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),transport:async(p,m)=>{await new Promise(z=>setTimeout(z,20));s.calls.push(1);}};
  const res=await Promise.all([1,2,3,4].map(()=>P.A.sendOnce(args)));
  assert.equal(res.filter(v=>v.state==='SENT').length,1);assert.equal(s.calls.length,1);
});
sq('another owner is refused',async()=>{
  const P=await peers();const {x,r}=await plan1('op-own');const s=sender();
  const res=await P.B.sendOnce({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),transport:s.transport});
  assert.equal(res.reason,'OWNER_MISMATCH');assert.equal(s.calls.length,0);
});
sq('negative: payload, quorum, authority/plan_digest binding, tampered plan, forged ballot',async()=>{
  const P=await peers();const {x,r}=await plan1('op-neg');const s=sender();
  const base={plan:r.plan,declared:declared(x),payload:PAYLOAD,authority:approve('auth-1'),transport:s.transport};
  const g=grant(P,r.plan);
  assert.equal((await P.A.sendOnce({...base,grant:g,payload:PAYLOAD+'x'})).reason,'PAYLOAD_MISMATCH');
  assert.equal((await P.A.sendOnce({...base,grant:[g[0]]})).reason,'GRANT_QUORUM');
  assert.equal((await P.A.sendOnce({...base,grant:[g[0],g[0]]})).reason,'GRANT_QUORUM');
  assert.equal((await P.A.sendOnce({...base,grant:[g[0],{id:'B',sig:g[0].sig}]})).reason,'GRANT_QUORUM');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:approve('other')})).reason,'AUTHORITY');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:approve('auth-1','sha256:'+'1'.repeat(64))})).reason,'AUTHORITY');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:async()=>({current:true,authority_ref:'auth-1'})})).reason,'AUTHORITY');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:async()=>({current:'true',authority_ref:'auth-1',plan_digest:r.plan_digest})})).reason,'AUTHORITY');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:async()=>({current:false,authority_ref:'auth-1',plan_digest:r.plan_digest})})).reason,'AUTHORITY');
  assert.equal((await P.A.sendOnce({...base,grant:g,authority:async()=>{throw new Error('x');}})).reason,'AUTHORITY');
  assert.equal((await P.A.sendOnce({...base,plan:r.plan.replace('"generation":1','"generation":2'),grant:g})).reason,'PLAN_INVALID');
  assert.equal((await P.A.sendOnce({...base,plan:' '+r.plan,grant:g})).reason,'PLAN_INVALID');
  assert.equal(s.calls.length,0);
  assert.equal((await P.A.sendOnce({...base,grant:g})).state,'SENT');
});
sq('a hand-written plan is not bound to the declared G1 and approval',async()=>{
  const s=sender();
  const base={payload:PAYLOAD,authority:approve('auth-1'),transport:s.transport};
  const sorted=o=>JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a],[b])=>a<b?-1:1)));
  {const P=await peers();const {x,r}=await plan1('op-hand');
    const forged=sorted({...parsePlan(r.plan).plan,target:'docs/other.md'});
    assert.ok(parsePlan(forged));
    assert.equal((await P.A.sendOnce({...base,plan:forged,declared:declared(x),grant:grant(P,forged)})).reason,'PLAN_UNBOUND');}
  {const P=await peers();const {r}=await plan1('op-hand2');const other=start('op-hand3',A);await propose(other,'apply',A,withPayload(PAYLOAD));
    assert.equal((await P.A.sendOnce({...base,plan:r.plan,declared:declared(other),grant:grant(P,r.plan)})).reason,'PLAN_UNBOUND');}
  {const P=await peers();const {r}=await plan1('op-hand4');
    assert.equal((await P.A.sendOnce({...base,plan:r.plan,grant:grant(P,r.plan)})).reason,'PLAN_UNBOUND');}
  assert.equal(s.calls.length,0);
});
sq('ballots are bound to the plan and one choice per voter per generation',async()=>{
  const P=await peers();const {r:r1}=await plan1('op-vote');const {r:r2}=await plan1('op-vote');
  assert.notEqual(r1.plan,r2.plan);
  assert.equal(P.B.voteSend(r1.plan).ok,true);
  assert.equal(P.B.voteSend(r2.plan).reason,'CONFLICTING_CHOICE');
});
sq('pin: once, conflicts refused, own key must match, settlement independent',async()=>{
  const P=await peers();
  const other=generateWitness();
  assert.equal(P.A.pin({ring:P.ring,settlement:P.settlement.publicKey}).ok,true);
  assert.equal(P.A.pin({ring:P.ring,settlement:other.publicKey}).reason,'PIN_CONFLICT');
  const fresh=await peers('scope-1',{pin:false});
  assert.equal(fresh.A.pin({ring:{...fresh.ring,A:other.publicKey},settlement:P.settlement.publicKey}).reason,'PIN_INVALID');
  assert.equal(fresh.A.pin({ring:fresh.ring,settlement:fresh.B.publicKey}).reason,'PIN_INVALID');
  assert.equal(fresh.A.pin({ring:{A:fresh.ring.A,B:fresh.ring.B},settlement:P.settlement.publicKey}).reason,'PIN_INVALID');
  assert.equal(fresh.A.pin({ring:{A:fresh.ring.A,B:fresh.ring.B,C:fresh.ring.B},settlement:P.settlement.publicKey}).reason,'PIN_INVALID');
  assert.equal(fresh.A.pin({ring:fresh.ring,settlement:P.settlement.publicKey,}).ok,true);
  fresh.A.close();
  const re=await openPeer({path:join(fresh.d,'A.db'),id:'A',scope:'scope-1'});
  assert.equal(re.pin({ring:fresh.ring,settlement:other.publicKey}).reason,'PIN_CONFLICT');
});
sq('missing pin or recreated same-name store cannot send even with replayed legitimate ballots',async()=>{
  const P=await peers();const {x,r}=await plan1('op-pin');const s=sender();
  const g=grant(P,r.plan);
  const d2=mkdtempSync(join(dir,'q'));
  const fresh=await openPeer({path:join(d2,'A.db'),id:'A',scope:'scope-1',init:true});
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:g,authority:approve('auth-1'),transport:s.transport};
  const res=await fresh.sendOnce(args);assert.equal(res.reason,'PIN_MISSING');assert.equal(res.send_right,'NOT_CONSUMED');
  assert.equal(fresh.voteSend(r.plan).reason,'PIN_MISSING');
  assert.equal(fresh.attestSender({plan:r.plan,nonce:newNonce(),expires_at:100}),null);
  // pinning the old ring on the new key is refused: its key is not the ring's key for A
  assert.equal(fresh.pin({ring:P.ring,settlement:P.settlement.publicKey}).reason,'PIN_INVALID');
  assert.equal((await fresh.sendOnce(args)).reason,'PIN_MISSING');
  assert.equal(s.calls.length,0);
  await assert.rejects(openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1',witnesses:{}}),/PEER_INPUT/);
});
sq('per-operation overrides of anchors or time are rejected',async()=>{
  const P=await peers();const {x,r}=await plan1('op-ovr');const s=sender();
  const base={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),transport:s.transport};
  for(const k of ['ring','witnesses','pins','now']){
    const res=await P.A.sendOnce({...base,[k]:P.ring});assert.equal(res.reason,'ARG_REJECTED');assert.equal(res.send_right,'NOT_CONSUMED');
  }
  assert.equal((await P.A.sendOnce({...base,bogus:1})).reason,'ARG_REJECTED');
  assert.equal(s.calls.length,0);
});
sq('transport failure leaves an unknown, never a resend',async()=>{
  const P=await peers();const {x,r}=await plan1('op-unk');let calls=0;
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),transport:async()=>{calls++;throw new Error('net');}};
  const a=await P.A.sendOnce(args);assert.equal(a.state,'SEND_UNKNOWN');assert.equal(a.resend_allowed,false);
  assert.equal((await P.A.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');assert.equal(calls,1);
  assert.equal(JSON.stringify(a).includes(PAYLOAD),false);
});
sq('missing store is not recreated; wrong identity refused',async()=>{
  const P=await peers();
  P.A.close();
  await assert.rejects(openPeer({path:join(P.d,'nope.db'),id:'A',scope:'scope-1'}),/PEER_STORE_MISSING/);
  await assert.rejects(openPeer({path:join(P.d,'A.db'),id:'B',scope:'scope-1'}),/PEER_IDENTITY/);
  // rename round-trip is a smoke check only: it does not prove the handle was released (POSIX can rename open files)
  renameSync(join(P.d,'A.db'),join(P.d,'A.moved'));renameSync(join(P.d,'A.moved'),join(P.d,'A.db'));
  await assert.rejects(openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1',init:true}),/PEER_EXISTS/);
});

// ---- takeover: the real flow apply -> send -> aborted -> retry -> generation 2
async function world(P,op,{lost=true,gate=null,seen=null}={}){
  const {x,r:r1}=await plan1(op);
  const g1=grant(P,r1.plan);
  const sending=P.A.sendOnce({plan:r1.plan,declared:declared(x),payload:PAYLOAD,grant:g1,authority:approve('auth-1'),transport:async()=>{if(seen)seen.push(1);if(gate)await gate;if(lost)throw new Error('lost');}});
  const res=gate?null:await sending;
  observe(x,[],'aborted');
  await propose(x,'retry',A,withPayload(PAYLOAD));
  const g1Declared=declared(x);
  const mk=async(owner='B',ref='auth-2',nonce=newNonce(),prior=r1.plan,priorRef='auth-1')=>createDispatchPlan({...g1Declared,payload:PAYLOAD,scope:'scope-1',owner,nonce,authority_ref:ref,prior,prior_authority_ref:priorRef});
  const r2=await mk();
  return {x,r1,r2,g1,res,sending,mk,d2:g1Declared};
}
function evidenceFor(P,r1,r2,{found=[],closed=true,drained=true,expires=100,nonce,extra={}}={}){
  const old=parsePlan(r1.plan);
  const body={scope:old.plan.scope,operation_id:old.plan.operation_id,generation:1,plan_digest:old.digest,payload_digest:old.plan.payload_digest,nonce:nonce??parsePlan(r2).plan.nonce,expires_at:expires};
  return {sender:P.A.attestSender({plan:r1.plan,nonce:body.nonce,expires_at:expires}),
    settlement:signEvidence(P.settlement.privateKey,{role:'settlement',...body,closed,drained,found,...extra})};
}
const pinsOf=P=>({ring:P.ring,settlement:P.settlement.publicKey});
const assess=(P,w,ev,now=10)=>assessEvidence({old:w.r1.plan,successor:w.r2.plan,sender:ev.sender,settlement:ev.settlement,pins:pinsOf(P),now});
const closeAll=(P,w,ev,ids=['A','B'])=>ids.map(i=>P[i].voteClose({old:w.r1.plan,successor:w.r2.plan,sender:ev.sender,settlement:ev.settlement,clock:clock()}));

sq('takeover real flow: confirmed aborted + re-approval sends generation 2 exactly once',async()=>{
  const P=await peers();const w=await world(P,'op-t');
  assert.equal(w.r2.state,'PLAN_READY');assert.equal(parsePlan(w.r2.plan).plan.generation,2);
  const ev=evidenceFor(P,w.r1,w.r2.plan);
  const ok=assess(P,w,ev);
  assert.equal(ok.state,'REISSUE_CONFIRMED');assert.match(ok.next_action,/manual/i);assert.equal(ok.resend_allowed,false);
  assert.match(JSON.stringify(JSON.parse(ev.sender.payload)),/"right_state":"unknown"/);
  const close=closeAll(P,w,ev);
  assert.ok(close.every(c=>c.ok),JSON.stringify(close));
  const s=sender();
  const args={plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['A','B'].map(i=>P[i].voteSend(w.r2.plan).ballot),fence:close.map(c=>c.ballot),old:w.r1.plan,evidence:ev,authority:approve('auth-2'),transport:s.transport,clock:clock()};
  const res=await P.B.sendOnce(args);assert.equal(res.state,'SENT',JSON.stringify(res));
  assert.equal((await P.B.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');assert.equal(s.calls.length,1);
  assert.equal((await P.A.sendOnce({plan:w.r1.plan,declared:w.d2,payload:PAYLOAD,grant:w.g1,authority:approve('auth-1'),transport:s.transport})).state,'HOLD');
  assert.equal(P.A.voteSend(w.r1.plan).reason,'GENERATION_CLOSED');
  assert.equal(s.calls.length,1);
});

sq('assess: strict evidence (drained, sealed, wrong signer, expiry, nonce, types, in-flight)',async()=>{
  const P=await peers();const w=await world(P,'op-ev');
  const ev=evidenceFor(P,w.r1,w.r2.plan);
  assert.equal(assess(P,w,ev).assessed,'REISSUE');
  assert.equal(assess(P,w,ev,1000).state,'HOLD');
  assert.equal(assess(P,w,ev,'10').state,'HOLD');
  assert.equal(assess(P,w,{...ev,settlement:null}).state,'HOLD');
  assert.equal(assess(P,w,{...ev,sender:null}).state,'HOLD');
  assert.equal(assess(P,w,{sender:ev.settlement,settlement:ev.sender}).state,'HOLD');
  assert.equal(assessEvidence({old:w.r1.plan,successor:w.r2.plan,sender:ev.sender,settlement:ev.settlement,pins:{ring:P.ring,settlement:P.A.publicKey},now:10}).state,'HOLD');
  assert.equal(assessEvidence({old:w.r1.plan,successor:w.r2.plan,sender:ev.sender,settlement:ev.settlement,pins:null,now:10}).state,'HOLD');
  const e=o=>({...ev,settlement:evidenceFor(P,w.r1,w.r2.plan,o).settlement});
  assert.deepEqual(assess(P,w,e({drained:false})).missing,['old_path_drained']);
  assert.deepEqual(assess(P,w,e({closed:false})).missing,['settlement_sealed']);
  assert.equal(assess(P,w,evidenceFor(P,w.r1,w.r2.plan,{nonce:'f'.repeat(32)})).state,'HOLD');
  assert.equal(assess(P,w,e({found:'x'})).state,'HOLD');
  assert.equal(assess(P,w,e({found:['x']})).state,'HOLD');
});

sq('assess outcomes: found, wrong effect, conflict, delivered-but-absent; no resend ever',async()=>{
  const P=await peers();const w=await world(P,'op-out');const pd=parsePlan(w.r1.plan).plan.payload_digest;
  const run=found=>assess(P,w,evidenceFor(P,w.r1,w.r2.plan,{found}));
  assert.equal(run([pd]).state,'NO_RESEND');
  assert.equal(run(['sha256:'+'0'.repeat(64)]).state,'REVIEW_COMPENSATION');
  assert.equal(run([pd,pd]).state,'HOLD');
  for(const r of [run([]),run([pd]),run(['sha256:'+'0'.repeat(64)])])assert.equal(r.resend_allowed,false);
  const ev=evidenceFor(P,w.r1,w.r2.plan,{found:[pd]});
  assert.equal(closeAll(P,w,ev)[0].ok,false);
  const s=sender();
  const res=await P.B.sendOnce({plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['B','C'].map(i=>P[i].voteSend(w.r2.plan).ballot),old:w.r1.plan,evidence:ev,authority:approve('auth-2'),transport:s.transport,clock:clock()});
  assert.equal(s.calls.length,0);assert.equal(res.resend_allowed,false);
  // a delivered right with an empty receiver search is a conflict, not a reissue
  const P2=await peers();const w2=await world(P2,'op-del',{lost:false});
  const e2=evidenceFor(P2,w2.r1,w2.r2.plan);
  assert.equal(assess(P2,w2,e2).state,'HOLD');assert.equal(assess(P2,w2,e2).reason,'EVIDENCE_CONFLICT');
});
sq('in-flight send: attest reports attempting; closure holds; the right is not erased',async()=>{
  const P=await peers();let open;const gate=new Promise(z=>{open=z;});
  const w=await world(P,'op-fl',{gate});
  await new Promise(z=>setTimeout(z,30));
  const ev=evidenceFor(P,w.r1,w.r2.plan);
  assert.match(ev.sender.payload,/"right_state":"attempting"/);
  const v=assess(P,w,ev);assert.equal(v.reason,'SEND_IN_FLIGHT');assert.equal(v.state,'HOLD');
  assert.equal(closeAll(P,w,ev)[0].ok,false);
  open();const done=await w.sending;assert.equal(done.state,'SEND_UNKNOWN');
  const after=evidenceFor(P,w.r1,w.r2.plan);assert.match(after.sender.payload,/"right_state":"unknown"/);
});
sq('attest before the owner sends tombstones the generation: late send refused',async()=>{
  const P=await peers();const {x,r}=await plan1('op-tomb');const s=sender();
  const att=P.A.attestSender({plan:r.plan,nonce:newNonce(),expires_at:100});
  assert.match(att.payload,/"right_state":"closed"/);assert.match(att.payload,/"consumed":false/);
  const res=await P.A.sendOnce({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),transport:s.transport});
  assert.equal(res.reason,'RIGHT_UNAVAILABLE');assert.equal(s.calls.length,0);
  assert.equal(P.A.attestSender({plan:r.plan,nonce:'x',expires_at:1}),null);
  assert.equal(P.A.attestSender({plan:r.plan,nonce:newNonce(),expires_at:1.5}),null);
  assert.equal(P.B.attestSender({plan:r.plan,nonce:newNonce(),expires_at:5}),null);
});
sq('SEND vs CLOSE: both orders conflict; owner own CLOSE blocks its send; split close and digest mismatch',async()=>{
  const P=await peers();const w=await world(P,'op-sc');const ev=evidenceFor(P,w.r1,w.r2.plan);
  // voter C voted SEND for a different generation-1 plan digest: it cannot close the real one
  const other=await plan1('op-sc');
  assert.equal(P.C.voteSend(other.r.plan).ok,true);
  assert.equal(closeAll(P,w,ev,['C'])[0].reason,'SEND_DIGEST_MISMATCH');
  // close first, then SEND for the old plan is refused; split close refused
  assert.equal(closeAll(P,w,ev,['B'])[0].ok,true);
  assert.equal(P.B.voteSend(w.r1.plan).reason,'GENERATION_CLOSED');
  const alt=await w.mk('C','auth-3');
  assert.equal(P.B.voteClose({old:w.r1.plan,successor:alt.plan,sender:evidenceFor(P,w.r1,alt.plan).sender,settlement:evidenceFor(P,w.r1,alt.plan).settlement,clock:clock()}).reason,'CONFLICTING_CHOICE');
  // the owner closes, then its own sendOnce (replayed G1 ballots) cannot take the right
  const s=sender();
  assert.equal(closeAll(P,w,ev,['A'])[0].ok,true);
  const res=await P.A.sendOnce({plan:w.r1.plan,declared:w.d2,payload:PAYLOAD,grant:w.g1,authority:approve('auth-1'),transport:s.transport});
  assert.notEqual(res.state,'SENT');assert.equal(s.calls.length,0);
});
sq('generation 2 link: reused authority/nonce, wrong target/payload/prior ref, wrong head grant are refused with reasons',async()=>{
  const P=await peers();const w=await world(P,'op-link');
  const bad=async(args,reason)=>{const r=await w.mk(...args);assert.equal(r.state,'HOLD');assert.equal(r.reason,'PLAN_LINK');assert.ok(r.link_failures.includes(reason),JSON.stringify(r.link_failures));assert.equal(r.send_right,'UNCHANGED');assert.match(r.next_action,/Rebuild generation 2/);};
  const old=parsePlan(w.r1.plan).plan;
  await bad(['B','auth-1'],'authority_not_renewed');
  await bad(['B','auth-2',old.nonce],'nonce_reused');
  await bad(['B','auth-2',newNonce(),w.r1.plan,'auth-9'],'prior_authority_ref');
  const none=await w.mk('B','auth-2',newNonce(),null,'auth-1');assert.equal(none.reason,'PLAN_LINK');
  // head grant mismatch: a different G1 plan than the declared head
  const alien=(await plan1('op-link',{payload:'other-payload'})).r;
  const mism=await createDispatchPlan({...w.d2,payload:PAYLOAD,scope:'scope-1',owner:'B',nonce:newNonce(),authority_ref:'auth-2',prior:alien.plan,prior_authority_ref:'auth-1'});
  assert.equal(mism.reason,'PLAN_LINK');assert.ok(mism.link_failures.includes('head_grant'));
  // generation 1 must not claim a prior
  const x=start('op-g1p',A);await propose(x,'apply',A,withPayload(PAYLOAD));
  assert.equal((await createDispatchPlan({...declared(x),payload:PAYLOAD,scope:'scope-1',owner:'A',nonce:newNonce(),authority_ref:'a',prior:w.r1.plan,prior_authority_ref:'x'})).reason,'PLAN_INVALID');
  // assess refuses an unlinked successor and changes no right
  const hand=JSON.stringify(Object.fromEntries(Object.entries({...parsePlan(w.r2.plan).plan,target:'docs/z.md'}).sort(([a],[b])=>a<b?-1:1)));
  const ev=evidenceFor(P,w.r1,hand);
  const v=assessEvidence({old:w.r1.plan,successor:hand,sender:ev.sender,settlement:ev.settlement,pins:pinsOf(P),now:10});
  assert.equal(v.reason,'PLAN_LINK');assert.ok(v.link_failures.includes('target'));
});
sq('expiry is re-checked after the authority callback returns; evidence must include drained',async()=>{
  const P=await peers();const w=await world(P,'op-exp');
  const ev=evidenceFor(P,w.r1,w.r2.plan,{expires:50});
  const close=closeAll(P,w,ev);assert.ok(close.every(c=>c.ok));
  let t=10;const s=sender();
  const args={plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['A','B'].map(i=>P[i].voteSend(w.r2.plan).ballot),fence:close.map(c=>c.ballot),old:w.r1.plan,evidence:ev,
    authority:async c=>{t=60;return {current:true,authority_ref:'auth-2',plan_digest:c.plan_digest};},transport:s.transport,clock:()=>t};
  const res=await P.B.sendOnce(args);
  assert.equal(res.state,'HOLD');assert.equal(res.reason,'EVIDENCE');assert.equal(res.send_right,'NOT_CONSUMED');assert.equal(s.calls.length,0);
  // a non-integer or throwing host clock never passes
  assert.equal((await P.B.sendOnce({...args,clock:()=>'10',authority:approve('auth-2')})).reason,'EVIDENCE');
  assert.equal((await P.B.sendOnce({...args,clock:undefined,authority:approve('auth-2')})).reason,'EVIDENCE');
  t=10;const ok=await P.B.sendOnce({...args,authority:approve('auth-2')});assert.equal(ok.state,'SENT');
});
sq('generation 2 refused without drained evidence, fence, or with the old plan unlinked',async()=>{
  const P=await peers();const w=await world(P,'op-nd');
  const ev=evidenceFor(P,w.r1,w.r2.plan,{drained:false});
  assert.equal(closeAll(P,w,ev)[0].ok,false);
  const good=evidenceFor(P,w.r1,w.r2.plan);
  const close=closeAll(P,w,good);
  const s=sender();
  const base={plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['A','B'].map(i=>P[i].voteSend(w.r2.plan).ballot),old:w.r1.plan,authority:approve('auth-2'),transport:s.transport,clock:clock()};
  assert.equal((await P.B.sendOnce({...base,fence:close.map(c=>c.ballot),evidence:ev})).reason,'EVIDENCE');
  assert.equal((await P.B.sendOnce({...base,fence:[],evidence:good})).reason,'FENCE_QUORUM');
  assert.equal((await P.B.sendOnce({...base,fence:close.map(c=>c.ballot),evidence:good,old:null})).state,'HOLD');
  assert.equal(s.calls.length,0);
});
sq('next_action is present and resend_allowed is false on every result',async()=>{
  const P=await peers();const w=await world(P,'op-na');
  const ev=evidenceFor(P,w.r1,w.r2.plan);
  for(const r of [w.r2,assess(P,w,ev),assess(P,w,ev,999),P.A.voteSend('x'),closeAll(P,w,ev,['A'])[0],P.A.pin({ring:{},settlement:''})]){
    assert.equal(r.resend_allowed,false);assert.equal(typeof r.next_action,'string');assert.ok(r.next_action.length>10);
  }
  assert.notEqual(assess(P,w,ev).next_action,'Hold. Obtain current independent evidence. There is no forced release.');
  assert.match(w.r2.next_action,/not permission/);
});

// ---- no node:sqlite: the real openPeer must refuse, create nothing and send nothing
if(!HAS_SQLITE){
  test('without node:sqlite the real openPeer always throws SQLITE_UNAVAILABLE, creates no file, sends nothing',async()=>{
    const d=mkdtempSync(join(dir,'n'));const path=join(d,'A.db');
    await assert.rejects(openPeer({path,id:'A',scope:'scope-1',init:true}),/SQLITE_UNAVAILABLE/);
    assert.equal(existsSync(path),false);
    writeFileSync(path,'');
    await assert.rejects(openPeer({path,id:'A',scope:'scope-1'}),/SQLITE_UNAVAILABLE/);
    assert.equal(readdirSync(d).length,1);
    // the pure planner still works and sends nothing
    const {r}=await plan1('op-nosql');assert.equal(r.state,'PLAN_READY');assert.equal(r.execution_authorized,false);
  });
}

// ---- dead sender: the right stays 'attempting'; only independent stopped+fenced evidence releases it
const STOP={sender_stopped:true,fenced:true};
// The old owner process dies (store closed, never completes) and restarts on the same store.
async function restartOwner(P){P.A.close();P.A=await openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1'});}
const hang=()=>new Promise(()=>{});
sq('dead sender, HTTP already received: stopped+fenced evidence gives NO_RESEND, successor sends 0, effect stays 1',async()=>{
  const P=await peers();const seen=[];const w=await world(P,'op-d1',{gate:hang(),seen});
  await new Promise(z=>setTimeout(z,30));assert.equal(seen.length,1);
  await restartOwner(P);
  const pd=parsePlan(w.r1.plan).plan.payload_digest;
  const ev=evidenceFor(P,w.r1,w.r2.plan,{found:[pd],extra:STOP});
  assert.match(ev.sender.payload,/"right_state":"attempting"/);
  const v=assess(P,w,ev);assert.equal(v.state,'NO_RESEND');assert.equal(v.reason,'ALREADY_EFFECTIVE');assert.equal(v.resend_allowed,false);
  const s=sender();
  const close=closeAll(P,w,ev);assert.ok(close.every(c=>!c.ok));
  const res=await P.B.sendOnce({plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['B','C'].map(i=>P[i].voteSend(w.r2.plan).ballot),old:w.r1.plan,evidence:ev,authority:approve('auth-2'),transport:s.transport,clock:clock()});
  assert.notEqual(res.state,'SENT');assert.equal(s.calls.length,0);
  // the attempting right was never rewritten
  assert.match(P.A.attestSender({plan:w.r1.plan,nonce:newNonce(),expires_at:100}).payload,/"right_state":"attempting"/);
});
sq('dead sender, died right after consuming the right: stopped+fenced evidence reissues, final effect exactly once',async()=>{
  const P=await peers();const seen=[];const w=await world(P,'op-d2',{gate:hang(),seen});
  await new Promise(z=>setTimeout(z,30));
  await restartOwner(P);
  const ev=evidenceFor(P,w.r1,w.r2.plan,{found:[],extra:STOP});
  assert.match(ev.sender.payload,/"right_state":"attempting"/);
  const v=assess(P,w,ev);assert.equal(v.state,'REISSUE_CONFIRMED');assert.equal(v.resend_allowed,false);
  const close=closeAll(P,w,ev);assert.ok(close.every(c=>c.ok),JSON.stringify(close));
  const s=sender();
  const args={plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['A','B'].map(i=>P[i].voteSend(w.r2.plan).ballot),fence:close.map(c=>c.ballot),old:w.r1.plan,evidence:ev,authority:approve('auth-2'),transport:s.transport,clock:clock()};
  assert.equal((await P.B.sendOnce({...args,authority:approve('wrong')})).reason,'AUTHORITY');
  assert.equal((await P.B.sendOnce({...args,fence:[close[0].ballot]})).reason,'FENCE_QUORUM');
  assert.equal((await P.B.sendOnce(args)).state,'SENT');
  assert.equal((await P.B.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');
  assert.equal(s.calls.length,1);
  // the old generation can never send again
  assert.equal((await P.A.sendOnce({plan:w.r1.plan,declared:w.d2,payload:PAYLOAD,grant:w.g1,authority:approve('auth-1'),transport:s.transport})).state,'HOLD');
  assert.equal(s.calls.length,1);
});
sq('attempting stays HOLD unless sealed, drained, stopped and fenced are all true, signed, fresh and bound',async()=>{
  const P=await peers();const w=await world(P,'op-d3',{gate:hang()});
  await new Promise(z=>setTimeout(z,30));
  const pd=parsePlan(w.r1.plan).plan.payload_digest;
  for(const found of [[],[pd]]){
    const run=(o={})=>evidenceFor(P,w.r1,w.r2.plan,{found,...o});
    const cases=[
      [run(),'sender_stopped'],
      [run({extra:{sender_stopped:true}}),'sender_path_fenced'],
      [run({extra:{fenced:true}}),'sender_stopped'],
      [run({extra:{sender_stopped:false,fenced:true}}),'sender_stopped'],
      [run({extra:{sender_stopped:true,fenced:false}}),'sender_path_fenced'],
      [run({extra:{sender_stopped:'true',fenced:true}}),'sender_stopped'],
      [run({extra:{sender_stopped:1,fenced:1}}),'sender_stopped'],
      [run({drained:false,extra:STOP}),'old_path_drained'],
      [run({closed:false,extra:STOP}),'settlement_sealed'],
    ];
    for(const [ev,miss] of cases){
      const v=assess(P,w,ev);assert.equal(v.state,'HOLD');assert.equal(v.reason,'SEND_IN_FLIGHT');assert.ok(v.missing.includes(miss),JSON.stringify(v.missing));
      assert.equal(v.assessed,undefined);assert.equal(closeAll(P,w,ev)[0].ok,false);
    }
    // evidence not signed by the pinned settlement key, from another plan, stale nonce or expired: still HOLD
    const good=run({extra:STOP});
    assert.notEqual(assess(P,w,good).state,'HOLD');
    const other=generateWitness();const forged=signEvidence(other.privateKey,{...JSON.parse(good.settlement.payload),role:'settlement'});
    assert.equal(assess(P,w,{...good,settlement:forged}).state,'HOLD');
    assert.equal(assess(P,w,{...good,settlement:good.sender}).state,'HOLD');
    assert.equal(assess(P,w,run({nonce:'e'.repeat(32),extra:STOP})).state,'HOLD');
    assert.equal(assess(P,w,good,1000).state,'HOLD');
    assert.equal(assess(P,w,{...good,sender:null}).state,'HOLD');
  }
  // sender-signed claims cannot stand in for the settlement witness's
  const forgedSender=P.A.attestSender({plan:w.r1.plan,nonce:parsePlan(w.r2.plan).plan.nonce,expires_at:100});
  assert.equal(assess(P,w,{sender:forgedSender,settlement:forgedSender}).state,'HOLD');
  // a live sender (in flight, no proof) is still HOLD and sendOnce of generation 2 sends nothing
  const s=sender();const ev=evidenceFor(P,w.r1,w.r2.plan);
  const res=await P.B.sendOnce({plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['B','C'].map(i=>P[i].voteSend(w.r2.plan).ballot),old:w.r1.plan,evidence:ev,authority:approve('auth-2'),transport:s.transport,clock:clock()});
  assert.equal(res.state,'HOLD');assert.equal(s.calls.length,0);
});
sq('stopped+fenced does not weaken other cases: delivered-but-absent and several matches stay HOLD',async()=>{
  const P=await peers();const w=await world(P,'op-d4',{lost:false});const pd=parsePlan(w.r1.plan).plan.payload_digest;
  assert.equal(assess(P,w,evidenceFor(P,w.r1,w.r2.plan,{extra:STOP})).reason,'EVIDENCE_CONFLICT');
  assert.equal(assess(P,w,evidenceFor(P,w.r1,w.r2.plan,{found:[pd,pd],extra:STOP})).state,'HOLD');
});

// ---- Dependency contracts pinned with concrete examples (documented at the definition sites). ----
test('canonical: key order is normalised at every depth, array order is preserved',()=>{
  assert.equal(canonical({b:1,a:{d:2,c:[3,1,2]}}),canonical({a:{c:[3,1,2],d:2},b:1}));
  assert.equal(canonical({b:1,a:{d:2,c:[3,1,2]}}),'{"a":{"c":[3,1,2],"d":2},"b":1}');
  assert.notEqual(canonical({a:[1,2]}),canonical({a:[2,1]}));
});
test('strict JSON: duplicate decoded keys, trailing content and deep nesting are rejected; key order is not normalised',()=>{
  for(const t of ['{"a":1,"a":2}','{"a":1,"\\u0061":2}','{"a":{"b":1,"b":1}}','{} x'])
    assert.throws(()=>parseJsonRejectDuplicateKeys(t),e=>e.message==='JSON_INVALID'&&typeof e.detail==='string',t);
  assert.throws(()=>parseJsonRejectDuplicateKeys('['.repeat(66)+']'.repeat(66),'MY_CODE'),e=>e.message==='MY_CODE');
  assert.throws(()=>parseJsonRejectDuplicateKeys(new Uint8Array([0x7b,0xff,0x7d])),e=>e.message==='JSON_INVALID');
  assert.doesNotThrow(()=>parseJsonRejectDuplicateKeys('['.repeat(64)+']'.repeat(64)));
  assert.deepEqual(Object.keys(parseJsonRejectDuplicateKeys('{"b":1,"a":2}')),['b','a']);
});
test('read: size limit, non-string input, duplicate keys and key order',()=>{
  const schema=schemas['task-action'];
  assert.equal(MAX_INPUT_BYTES,1048576);
  assert.equal(read({},schema,'x').errors[0].code,'INPUT_NOT_JSON_TEXT');
  assert.equal(read('{"a":"'+'x'.repeat(MAX_INPUT_BYTES)+'"}',schema,'x').errors[0].code,'INPUT_TOO_LARGE');
  assert.equal(read('"'+'あ'.repeat(Math.ceil(MAX_INPUT_BYTES/3)+1)+'"',schema,'x').errors[0].code,'INPUT_TOO_LARGE');
  assert.equal(read('{"id":"a","id":"b"}',schema,'x').errors[0].code,'JSON_INVALID');
  assert.equal(read('{"__proto__":{}}',schema,'x').errors[0].code,'RESERVED_JSON_KEY');
  assert.equal(read('{"n":9007199254740993}',schema,'x').errors[0].code,'UNSAFE_INTEGER');
  const a=read('{"schema_version":"0.3","id":"a1","kind":"k","parameters":{}}',schema,'x');
  const b=read('{"parameters":{},"kind":"k","id":"a1","schema_version":"0.3"}',schema,'x');
  assert.deepEqual(a.errors,b.errors);
});
test('G1 binding: digest ignores key order, detects tampering, and reviews/approval stay unauthenticated declarations',async()=>{
  const data=makeScenario(scenarios[0],{bundle:JSON.parse(bundle),task:JSON.parse(readFileSync(new URL('../examples/task.json',import.meta.url),'utf8')),handoff:JSON.parse(readFileSync(new URL('../examples/handoff.json',import.meta.url),'utf8'))});
  data.action={schema_version:'0.3',id:'act-1',kind:'software-change',parameters:{output:'src/example.mjs',change:'c',test_plan:'t'}};
  const J=JSON.stringify;
  const rev=o=>Object.fromEntries(Object.entries(o).reverse());
  const s1=await core.describeTaskAction(J(data.bundle),J(data.task),J(data.action));
  assert.equal(s1.valid,true,J(s1.errors));
  const s2=await core.describeTaskAction(J(data.bundle),J(data.task),J(rev(data.action)));
  assert.equal(s2.subject_digest,s1.subject_digest);
  const route=data.bundle.routes.find(r=>r.task_type===data.task.type);
  const d=s1.subject_digest;
  const binding={schema_version:'0.3',subject_digest:d,reviews:[{subject_digest:d,role_id:route.reviewers[0],decision:'pass'}],human_approval:{subject_digest:d,role_id:route.accountable,decision:'approved'}};
  const ok=await core.validateTaskActionBinding(J(data.bundle),J(data.task),J(data.action),J(binding));
  assert.equal(ok.valid,true,J(ok.errors));
  for(const f of ['execution_authorized','identity_verified','review_authenticated','human_approval_authenticated'])assert.equal(ok[f],false);
  const tampered={...data.action,parameters:{...data.action.parameters,change:'other'}};
  const bad=await core.validateTaskActionBinding(J(data.bundle),J(data.task),J(tampered),J(binding));
  assert.equal(bad.valid,false);assert.ok(bad.errors.some(e=>e.code==='G1_SUBJECT_MISMATCH'));
  const badDigest=await core.validateTaskActionBinding(J(data.bundle),J(data.task),J(data.action),J({...binding,subject_digest:'sha256:'+'0'.repeat(64)}));
  assert.equal(badDigest.valid,false);
});

// ---- Runtime hardening ----
const POSIX=process.platform!=='win32';
const patched=(name,fake,fn)=>async()=>{ // temporarily replace one fs function that the runtime imports by name
  const real=fs[name];fs[name]=fake(real);syncBuiltinESMExports();
  try{return await fn();}finally{fs[name]=real;syncBuiltinESMExports();}
};
const storeDir=()=>mkdtempSync(join(dir,'s'));
sq('sendOnce rejects non-function authority/transport before the right is consumed',async()=>{
  const P=await peers();const {x,r}=await plan1('op-hd');const s=sender();
  const base={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan)};
  for(const bad of [undefined,null,'fn',{},42]){
    assert.equal((await P.A.sendOnce({...base,authority:bad,transport:s.transport})).reason,'HANDLER_INVALID');
    assert.equal((await P.A.sendOnce({...base,authority:approve('auth-1'),transport:bad})).reason,'HANDLER_INVALID');
  }
  assert.equal(s.calls.length,0);
  const ok=await P.A.sendOnce({...base,authority:approve('auth-1'),transport:s.transport});
  assert.equal(ok.state,'SENT');assert.equal(s.calls.length,1);
});
sq('pins accept public-key PEM strings only: private keys, Buffers and key objects are refused',async()=>{
  const P=await peers('scope-1',{pin:false});const settlement=generateWitness();
  const ring=Object.fromEntries(['A','B','C'].map(i=>[i,P[i].publicKey]));
  const priv=generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'});
  const pubObj=generateKeyPairSync('ed25519').publicKey;
  const own=P.A.publicKey;
  const variants=[
    {ring,settlement:priv},
    {ring,settlement:Buffer.from(settlement.publicKey)},
    {ring,settlement:pubObj},
    {ring:{...ring,B:priv},settlement:settlement.publicKey},
    {ring:{...ring,A:Buffer.from(own)},settlement:settlement.publicKey},
    {ring:{...ring,C:generateKeyPairSync('ed25519').privateKey},settlement:settlement.publicKey},
    {ring:{...ring,C:settlement.publicKey+'garbage'},settlement:settlement.publicKey},
  ];
  for(const v of variants)assert.equal(P.A.pin(v).reason,'PIN_INVALID');
  assert.equal(P.A.pin({ring,settlement:settlement.publicKey}).ok,true);
});
sq('pin reads back correctly after restart; tampered stored pin fails closed',async()=>{
  const P=await peers();const path=join(P.d,'A.db');
  P.A.close();
  const again=await openPeer({path,id:'A',scope:'scope-1'});
  assert.equal(again.pin({ring:P.ring,settlement:P.settlement.publicKey}).ok,true);
  assert.equal(again.pin({ring:P.ring,settlement:generateWitness().publicKey}).reason,'PIN_CONFLICT');
  const {x,r}=await plan1('op-rs');const s=sender();
  const res=await again.sendOnce({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan,['B','C']),authority:approve('auth-1'),transport:s.transport});
  assert.equal(res.state,'SENT');
  again.close();
  const {DatabaseSync}=await import('node:sqlite');
  const raw=new DatabaseSync(path);
  raw.prepare('UPDATE pins SET settlement=?').run(generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}));
  raw.close();
  await assert.rejects(openPeer({path,id:'A',scope:'scope-1'}),/PEER_IDENTITY/);
});
sq('init creates the store exclusively with mode 0600 and never overwrites an existing file',async()=>{
  const d=storeDir();const path=join(d,'X.db');
  const p=await openPeer({path,id:'X',scope:'scope-1',init:true});p.close();
  if(POSIX)assert.equal(statSync(path).mode&0o077,0);
  const before=readFileSync(path);
  await assert.rejects(openPeer({path,id:'X',scope:'scope-1',init:true}),/PEER_EXISTS/);
  assert.deepEqual(readFileSync(path),before);
  const missing=join(d,'none.db');
  await assert.rejects(openPeer({path:missing,id:'X',scope:'scope-1'}),/PEER_STORE_MISSING/);
  assert.equal(existsSync(missing),false);
});
sq('POSIX: failure to restrict the key store stops init; nothing is deleted or recreated',{skip:!POSIX&&'POSIX only'},patched('chmodSync',()=>()=>{throw new Error('EPERM');},async()=>{
  const d=storeDir();const path=join(d,'X.db');
  await assert.rejects(openPeer({path,id:'X',scope:'scope-1',init:true}),/PEER_PERMISSIONS/);
  assert.equal(existsSync(path),true); // no automatic deletion; the file is left for the host
  renameSync(path,join(d,'moved.db'));
}));
sq('POSIX: store in a directory other users can write to, or a symlinked store, is refused',{skip:!POSIX&&'POSIX only'},async()=>{
  const d=storeDir();const path=join(d,'X.db');
  const p=await openPeer({path,id:'X',scope:'scope-1',init:true});p.close();
  const link=join(d,'link.db');symlinkSync(path,link);
  await assert.rejects(openPeer({path:link,id:'X',scope:'scope-1'}),/PEER_STORE_INVALID/);
  symlinkSync(join(d,'nowhere'),join(d,'L3.db')); // a dangling link is never followed to create a store
  await assert.rejects(openPeer({path:join(d,'L3.db'),id:'X',scope:'scope-1',init:true}),/PEER_EXISTS/);
  assert.equal(existsSync(join(d,'nowhere')),false);
  chmodSync(d,0o777);
  try{
    await assert.rejects(openPeer({path,id:'X',scope:'scope-1'}),/PEER_DIR_UNSAFE/);
    await assert.rejects(openPeer({path:join(d,'Y.db'),id:'Y',scope:'scope-1',init:true}),/PEER_DIR_UNSAFE/);
    assert.equal(existsSync(join(d,'Y.db')),false);
  }finally{chmodSync(d,0o700);}
});
sq('existing store swapped for another file between claim and open fails closed (PEER_STORE_CHANGED)',{skip:!POSIX&&'POSIX only'},async()=>{
  const d=storeDir();const path=join(d,'X.db');const other=join(d,'Y.db');
  (await openPeer({path,id:'X',scope:'scope-1',init:true})).close();
  (await openPeer({path:other,id:'X',scope:'scope-1',init:true})).close();
  const swap={done:false,fn:p=>{renameSync(p,join(d,'orig.db'));renameSync(other,p);}};
  const real=fs.lstatSync;
  fs.lstatSync=function(p,...a){if(typeof p==='string'&&p===path&&!swap.done){swap.done=true;swap.fn(p);}return real.call(this,p,...a);};
  syncBuiltinESMExports();
  try{await assert.rejects(openPeer({path,id:'X',scope:'scope-1'}),/PEER_STORE_CHANGED/);}
  finally{fs.lstatSync=real;syncBuiltinESMExports();}
  assert.equal(swap.done,true);
  renameSync(path,join(d,'swapped.db')); // smoke check only; rename succeeding does not prove the handle was released
});
sq('existing store deleted between claim and open: SQLite creates an empty file, which is refused and left for the host',{skip:!POSIX&&'POSIX only'},async()=>{
  const d=storeDir();const path=join(d,'X.db');
  (await openPeer({path,id:'X',scope:'scope-1',init:true})).close();
  const real=fs.fstatSync;let done=false;
  fs.fstatSync=function(fd,...a){const r=real.call(this,fd,...a);if(!done){done=true;unlinkSync(path);}return r;};
  syncBuiltinESMExports();
  try{await assert.rejects(openPeer({path,id:'X',scope:'scope-1'}),/PEER_STORE_CHANGED/);}
  finally{fs.fstatSync=real;syncBuiltinESMExports();}
  assert.equal(done,true);
  assert.equal(statSync(path).size,0); // the unavoidable empty file: not used, not deleted
  await assert.rejects(openPeer({path,id:'X',scope:'scope-1'}),/./); // an empty store never opens as a peer
});
sq('openPeer rejects non-string ids, scopes and non-boolean init with PEER_INPUT before creating anything',async()=>{
  const d=mkdtempSync(join(dir,'v'));let converted=0;
  const sneaky={toString(){converted++;return 'A';},valueOf(){converted++;return 'A';}};
  const bad=[['number id',{id:1,scope:'scope-1'}],['number scope',{id:'A',scope:1}],
    ['undefined id',{id:undefined,scope:'scope-1'}],['undefined scope',{id:'A',scope:undefined}],
    ['array id',{id:['A'],scope:'scope-1'}],['array scope',{id:'A',scope:['scope-1']}],
    ['object id',{id:sneaky,scope:'scope-1'}],['object scope',{id:'A',scope:sneaky}],
    ['string init',{id:'A',scope:'scope-1',init:'true'}],['number init',{id:'A',scope:'scope-1',init:1}],
    ['null init',{id:'A',scope:'scope-1',init:null}],['object init',{id:'A',scope:'scope-1',init:{}}],
    ['array init',{id:'A',scope:'scope-1',init:[true]}]];
  let n=0;
  for(const [name,o] of bad){
    const path=join(d,`bad${n++}.db`);
    await assert.rejects(openPeerRaw({path,...o}),/PEER_INPUT/,name);
    assert.equal(existsSync(path),false,name+': no file created');
  }
  assert.equal(converted,0,'no implicit conversion of id or scope');
  assert.deepEqual(readdirSync(d),[]);
  // an omitted init still means false: a missing store is not created
  const missing=join(d,'missing.db');
  await assert.rejects(openPeerRaw({path:missing,id:'A',scope:'scope-1'}),/PEER_STORE_MISSING/);
  assert.equal(existsSync(missing),false);
});
