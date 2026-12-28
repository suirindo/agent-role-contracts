import test from 'node:test';
import assert from 'node:assert/strict';
import fs,{mkdtempSync,rmSync,existsSync,writeFileSync,readdirSync,renameSync,symlinkSync,statSync,readFileSync,chmodSync,unlinkSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {generateKeyPairSync} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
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
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:s.transport};
  const a=await P.A.sendOnce(args);assert.equal(a.state,'SENT');assert.equal(a.exactly_once_claimed,false);assert.equal(s.calls.length,1);
  assert.equal(s.calls[0][1].idempotency_key,'op-h');
  assert.equal((await P.A.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');
  P.A.close();
  const again=await openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1'});
  assert.equal((await again.sendOnce(args)).reason,'RIGHT_UNAVAILABLE');assert.equal(s.calls.length,1);
});
sq('concurrent sends on one peer: exactly one transport call',async()=>{
  const P=await peers();const {x,r}=await plan1('op-race');const s=sender();
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:async(p,m)=>{await new Promise(z=>setTimeout(z,20));s.calls.push(1);}};
  const res=await Promise.all([1,2,3,4].map(()=>P.A.sendOnce(args)));
  assert.equal(res.filter(v=>v.state==='SENT').length,1);assert.equal(s.calls.length,1);
});
sq('another owner is refused',async()=>{
  const P=await peers();const {x,r}=await plan1('op-own');const s=sender();
  const res=await P.B.sendOnce({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:s.transport});
  assert.equal(res.reason,'OWNER_MISMATCH');assert.equal(s.calls.length,0);
});
sq('negative: payload, quorum, authority/plan_digest binding, tampered plan, forged ballot',async()=>{
  const P=await peers();const {x,r}=await plan1('op-neg');const s=sender();
  const base={plan:r.plan,declared:declared(x),payload:PAYLOAD,authority:approve('auth-1'),clock:clock(3),transport:s.transport};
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
  const base={payload:PAYLOAD,authority:approve('auth-1'),clock:clock(3),transport:s.transport};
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
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:g,authority:approve('auth-1'),clock:clock(3),transport:s.transport};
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
  const base={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:s.transport};
  for(const k of ['ring','witnesses','pins','now']){
    const res=await P.A.sendOnce({...base,[k]:P.ring});assert.equal(res.reason,'ARG_REJECTED');assert.equal(res.send_right,'NOT_CONSUMED');
  }
  assert.equal((await P.A.sendOnce({...base,bogus:1})).reason,'ARG_REJECTED');
  assert.equal(s.calls.length,0);
});
sq('transport failure leaves an unknown, never a resend',async()=>{
  const P=await peers();const {x,r}=await plan1('op-unk');let calls=0;
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:async()=>{calls++;throw new Error('net');}};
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

// ---- takeover: the real flow apply -> send -> settlement evidence -> aborted -> retry -> generation 2
const STOP={sender_stopped:true,fenced:true,fenced_at:4}; // after the send (3), before the search ends (5)
const effect=(payload_digest,target=A)=>({target,payload_digest});
// The inquiry nonce is chosen first. The successor plan reuses it, so no evidence has to be predicted.
async function world(P,op,{lost=true,gate=null,seen=null,evidence={}}={}){
  const {x,r:r1}=await plan1(op);
  const g1=grant(P,r1.plan);
  const sending=P.A.sendOnce({plan:r1.plan,declared:declared(x),payload:PAYLOAD,grant:g1,authority:approve('auth-1'),clock:clock(3),transport:async()=>{if(seen)seen.push(1);if(gate)await gate;if(lost)throw new Error('lost');}});
  const res=gate?null:await sending;
  const inquiry=newNonce();
  observe(x,[],'aborted',dg(settle(P,r1,inquiry,evidence).payload));
  await propose(x,'retry',A,withPayload(PAYLOAD));
  const g1Declared=declared(x);
  const mk=async(owner='B',ref='auth-2',nonce=inquiry,prior=r1.plan,priorRef='auth-1')=>createDispatchPlan({...g1Declared,payload:PAYLOAD,scope:'scope-1',owner,nonce,authority_ref:ref,prior,prior_authority_ref:priorRef});
  const r2=await mk();
  return {x,r1,r2,g1,res,sending,mk,d2:g1Declared};
}
function settle(P,r1,nonce,{found=[],closed=true,drained=true,expires=100,queries=2,cutoff=5,extra=STOP}={}){
  const {plan,digest}=parsePlan(r1.plan);
  return signEvidence(P.settlement.privateKey,{role:'settlement',scope:plan.scope,operation_id:plan.operation_id,generation:1,
    target:plan.target,plan_digest:digest,payload_digest:plan.payload_digest,nonce,expires_at:expires,closed,drained,found,queries,cutoff,...extra});
}
function evidenceFor(P,r1,r2,o={}){
  const nonce=o.nonce??parsePlan(r2).plan.nonce;
  return {sender:P.A.attestSender({plan:r1.plan,nonce,expires_at:o.expires??100}),settlement:settle(P,r1,nonce,o)};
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
  assert.equal((await P.A.sendOnce({plan:w.r1.plan,declared:w.d2,payload:PAYLOAD,grant:w.g1,authority:approve('auth-1'),clock:clock(3),transport:s.transport})).state,'HOLD');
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
  const same=effect(pd),other=effect('sha256:'+'0'.repeat(64));
  assert.equal(run([same]).state,'NO_RESEND');
  assert.equal(run([other]).state,'REVIEW_COMPENSATION');assert.equal(run([other]).reason,'WRONG_EFFECT');
  assert.equal(run([same,same]).state,'HOLD');
  for(const r of [run([]),run([same]),run([other])])assert.equal(r.resend_allowed,false);
  const ev=evidenceFor(P,w.r1,w.r2.plan,{found:[same]});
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
  const ev=evidenceFor(P,w.r1,w.r2.plan,{extra:{}});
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
  const res=await P.A.sendOnce({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:s.transport});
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
  const res=await P.A.sendOnce({plan:w.r1.plan,declared:w.d2,payload:PAYLOAD,grant:w.g1,authority:approve('auth-1'),clock:clock(3),transport:s.transport});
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
  const P=await peers();const w=await world(P,'op-exp',{evidence:{expires:50}});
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
// The old owner process dies (store closed, never completes) and restarts on the same store.
async function restartOwner(P){P.A.close();P.A=await openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1'});}
const hang=()=>new Promise(()=>{});
sq('dead sender, HTTP already received: stopped+fenced evidence gives NO_RESEND, successor sends 0, effect stays 1',async()=>{
  const P=await peers();const seen=[];const w=await world(P,'op-d1',{gate:hang(),seen});
  await new Promise(z=>setTimeout(z,30));assert.equal(seen.length,1);
  await restartOwner(P);
  const pd=parsePlan(w.r1.plan).plan.payload_digest;
  const ev=evidenceFor(P,w.r1,w.r2.plan,{found:[effect(pd)],extra:STOP});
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
  assert.equal((await P.A.sendOnce({plan:w.r1.plan,declared:w.d2,payload:PAYLOAD,grant:w.g1,authority:approve('auth-1'),clock:clock(3),transport:s.transport})).state,'HOLD');
  assert.equal(s.calls.length,1);
});
sq('attempting stays HOLD unless sealed, drained, stopped and fenced are all true, signed, fresh and bound',async()=>{
  const P=await peers();const w=await world(P,'op-d3',{gate:hang()});
  await new Promise(z=>setTimeout(z,30));
  const pd=parsePlan(w.r1.plan).plan.payload_digest;
  for(const found of [[],[effect(pd)]]){
    const run=(o={})=>evidenceFor(P,w.r1,w.r2.plan,{found,...o});
    const cases=[
      [run({extra:{}}),'sender_stopped'],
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
  const s=sender();const ev=evidenceFor(P,w.r1,w.r2.plan,{extra:{}});
  const res=await P.B.sendOnce({plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['B','C'].map(i=>P[i].voteSend(w.r2.plan).ballot),old:w.r1.plan,evidence:ev,authority:approve('auth-2'),transport:s.transport,clock:clock()});
  assert.equal(res.state,'HOLD');assert.equal(s.calls.length,0);
});
sq('stopped+fenced does not weaken other cases: delivered-but-absent and several matches stay HOLD',async()=>{
  const P=await peers();const w=await world(P,'op-d4',{lost:false});const pd=parsePlan(w.r1.plan).plan.payload_digest;
  assert.equal(assess(P,w,evidenceFor(P,w.r1,w.r2.plan,{extra:STOP})).reason,'EVIDENCE_CONFLICT');
  assert.equal(assess(P,w,evidenceFor(P,w.r1,w.r2.plan,{found:[effect(pd),effect(pd)],extra:STOP})).state,'HOLD');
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
  const base={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),clock:clock(3)};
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
  const res=await again.sendOnce({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan,['B','C']),authority:approve('auth-1'),clock:clock(3),transport:s.transport});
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
  fs.lstatSync=function(p,...a){const st=real.call(this,p,...a);if(p===path&&!swap.done){swap.done=true;swap.fn(p);}return st;}; // right after the claim
  syncBuiltinESMExports();
  try{await assert.rejects(openPeer({path,id:'X',scope:'scope-1'}),/PEER_STORE_CHANGED/);}
  finally{fs.lstatSync=real;syncBuiltinESMExports();}
  assert.equal(swap.done,true);
  renameSync(path,join(d,'swapped.db')); // smoke check only; rename succeeding does not prove the handle was released
});
sq('existing store deleted between claim and open: SQLite creates an empty file, which is refused and left for the host',{skip:!POSIX&&'POSIX only'},async()=>{
  const d=storeDir();const path=join(d,'X.db');
  (await openPeer({path,id:'X',scope:'scope-1',init:true})).close();
  const real=fs.lstatSync;let done=false;
  fs.lstatSync=function(p,...a){const r=real.call(this,p,...a);if(p===path&&!done){done=true;unlinkSync(path);}return r;};
  syncBuiltinESMExports();
  try{await assert.rejects(openPeer({path,id:'X',scope:'scope-1'}),/PEER_STORE_CHANGED/);}
  finally{fs.lstatSync=real;syncBuiltinESMExports();}
  assert.equal(done,true);
  assert.equal(statSync(path).size,0); // the unavoidable empty file: not used, not deleted
  if(POSIX)chmodSync(path,0o600);
  await assert.rejects(openPeer({path,id:'X',scope:'scope-1'}),/PEER_STORE_INVALID/); // an empty store never opens as a peer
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

// ---- Recovery conditions: what a zero, a wrong target and a lost response may and may not lead to. ----
const inquire=(P,r1,nonce,o,now=10)=>assessEvidence({old:r1.plan,nonce,sender:P.A.attestSender({plan:r1.plan,nonce,expires_at:100}),settlement:settle(P,r1,nonce,o),pins:pinsOf(P),now});
sq('end to end: send, independent settlement, consistent history',async()=>{
  const P=await peers();const {x,r}=await plan1('op-e2e');const s=sender();
  const res=await P.A.sendOnce({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:s.transport});
  assert.equal(res.state,'SENT');assert.equal(res.submitted,1);assert.equal(res.right_state,'delivered');
  const v=inquire(P,r,newNonce(),{found:[effect(dg(s.calls[0][0]),s.calls[0][1].target)]});
  assert.equal(v.state,'NO_RESEND');assert.equal(v.settlement_digest,undefined);
  observe(x,[s.calls[0][1].target]);assert.equal(x.anchor.submitted,res.submitted);
  const report=await core.validateTaskRecovery(bundle,JSON.stringify(x.anchor),JSON.stringify(x.history));
  assert.equal(report.state,'CONSISTENT');assert.equal(s.calls.length,1);
});
sq('lost response, effect received late: one empty query holds, the next finds it, history never says aborted',async()=>{
  const P=await peers();const {x,r}=await plan1('op-late');const received=[];
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:async(p,m)=>{received.push(effect(dg(p),m.target));throw new Error('response lost');}};
  const res=await P.A.sendOnce(args);
  assert.equal(res.state,'SEND_UNKNOWN');assert.equal(res.submitted,1);assert.equal(res.right_state,'unknown');
  const early=inquire(P,r,newNonce(),{found:[],queries:1});
  assert.equal(early.state,'HOLD');assert.deepEqual(early.missing,['settlement_requery']);assert.equal(early.settlement_digest,undefined);
  const late=inquire(P,r,newNonce(),{found:received});
  assert.equal(late.state,'NO_RESEND');assert.equal(late.settlement_digest,undefined);
  observe(x,[A]);
  const report=await core.validateTaskRecovery(bundle,JSON.stringify(x.anchor),JSON.stringify(x.history));
  assert.equal(report.state,'CONSISTENT');assert.equal(JSON.stringify(x.history).includes('aborted'),false);
  assert.equal(received.length,1);
});
sq('a used right with zero found is held until the old path is signed as stopped and fenced',async()=>{
  const P=await peers();const w=await world(P,'op-zero');
  for(const [extra,miss] of [[{},['sender_stopped','sender_path_fenced']],[{sender_stopped:true},['sender_path_fenced']],[{fenced:true},['sender_stopped']],[{sender_stopped:1,fenced:'true'},['sender_stopped','sender_path_fenced']]]){
    const ev=evidenceFor(P,w.r1,w.r2.plan,{extra});const v=assess(P,w,ev);
    assert.equal(v.state,'HOLD');assert.equal(v.reason,'OLD_PATH_OPEN');assert.deepEqual(v.missing,miss);
    assert.equal(v.right_state,'unknown');assert.equal(closeAll(P,w,ev)[0].ok,false);
  }
  assert.equal(assess(P,w,evidenceFor(P,w.r1,w.r2.plan)).state,'REISSUE_CONFIRMED');
});
sq('a right that was provably never used needs no fence',async()=>{
  const P=await peers();const {r}=await plan1('op-unused');
  const v=inquire(P,r,newNonce(),{extra:{}});
  assert.equal(v.state,'REISSUE_CONFIRMED');assert.match(v.settlement_digest,/^sha256:/);
});
sq('same payload at the wrong target is WRONG_TARGET in the runtime, the planner and the validator',async()=>{
  const P=await peers();const w=await world(P,'op-wt');const pd=parsePlan(w.r1.plan).plan.payload_digest;
  for(const found of [[effect(pd,'docs/b.md')],[effect(pd),effect(pd,'docs/b.md')]]){
    const v=assess(P,w,evidenceFor(P,w.r1,w.r2.plan,{found}));
    assert.equal(v.state,'REVIEW_COMPENSATION');assert.equal(v.reason,'WRONG_TARGET');assert.equal(v.resend_allowed,false);
  }
  const {x}=await plan1('op-wt2');observe(x,['docs/b.md']);
  assert.equal((await core.validateTaskRecovery(bundle,JSON.stringify(x.anchor),JSON.stringify(x.history))).reason,'WRONG_TARGET');
  const plan=await createDispatchPlan({...declared(x),payload:PAYLOAD,scope:'scope-1',owner:'A',nonce:newNonce(),authority_ref:'a'});
  assert.equal(plan.state,'HOLD');assert.equal(plan.reason,'WRONG_TARGET');
});
sq('settlement must name the plan target, a real cutoff and well-formed effects',async()=>{
  const P=await peers();const w=await world(P,'op-form');const pd=parsePlan(w.r1.plan).plan.payload_digest;
  const run=o=>assess(P,w,evidenceFor(P,w.r1,w.r2.plan,o));
  assert.deepEqual(run({extra:{...STOP,target:'docs/b.md'}}).missing,['matching_evidence']);
  for(const o of [{cutoff:null},{cutoff:11},{cutoff:'5'},{queries:0},{queries:1.5},{queries:'2'}])assert.deepEqual(run(o).missing,['settlement_query_record'],JSON.stringify(o));
  assert.deepEqual(run({queries:1}).missing,['settlement_requery']);
  for(const bad of [pd,null,[],{payload_digest:pd},{target:A},{...effect(pd),note:'x'},effect('x'),effect(pd,'../x y')])
    assert.deepEqual(run({found:[bad]}).missing,['settlement_found_list'],JSON.stringify(bad));
});
sq('a retry stands only on the very settlement its history cites',async()=>{
  const P=await peers();const w=await world(P,'op-cite');
  // same witness, same nonce, also zero found, but not the document the history and approval were built on
  const other=evidenceFor(P,w.r1,w.r2.plan,{cutoff:6});const v=assess(P,w,other);
  assert.equal(v.state,'HOLD');assert.equal(v.reason,'ABORT_UNBOUND');
  const close=closeAll(P,w,other);assert.ok(close.every(c=>!c.ok));
  // a later settlement that found the effect always wins over a recorded abort
  assert.equal(assess(P,w,evidenceFor(P,w.r1,w.r2.plan,{found:[effect(parsePlan(w.r1.plan).plan.payload_digest)]})).state,'NO_RESEND');
  const good=closeAll(P,w,evidenceFor(P,w.r1,w.r2.plan)).map(c=>c.ballot);const s=sender();
  const args={plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['A','B'].map(i=>P[i].voteSend(w.r2.plan).ballot),fence:good,old:w.r1.plan,authority:approve('auth-2'),transport:s.transport,clock:clock()};
  assert.equal((await P.B.sendOnce({...args,evidence:other})).reason,'ABORT_UNBOUND');assert.equal(s.calls.length,0);
  const sent=await P.B.sendOnce({...args,evidence:evidenceFor(P,w.r1,w.r2.plan)});
  assert.equal(sent.state,'SENT');assert.equal(sent.submitted,2);
  // both generations of one operation present the same key, so the receiver can deduplicate a late first send
  assert.equal(s.calls[0][1].idempotency_key,'op-cite');assert.equal(s.calls[0][1].generation,2);
});
sq('an inquiry without a successor plan can never close a generation',async()=>{
  const P=await peers();const {r}=await plan1('op-inq');const nonce=newNonce();
  const ev={sender:P.A.attestSender({plan:r.plan,nonce,expires_at:100}),settlement:settle(P,r,nonce)};
  assert.equal(P.B.voteClose({old:r.plan,...ev,clock:clock()}).reason,'PLAN_LINK');
  assert.equal(P.B.voteClose({old:r.plan,...ev,nonce,clock:clock()}).reason,'ARG_REJECTED');
  for(const bad of ['x',null,1])assert.equal(assessEvidence({old:r.plan,nonce:bad,...ev,pins:pinsOf(P),now:10}).state,'HOLD');
  assert.deepEqual(assessEvidence({old:r.plan,nonce:newNonce(),...ev,pins:pinsOf(P),now:10}).missing,['fresh_inquiry_nonce']);
  assert.equal(assessEvidence({old:r.plan,successor:r.plan,nonce,...ev,pins:pinsOf(P),now:10}).state,'HOLD');
});
sq('approval revoked after the votes: nothing is sent and the right stays unused',async()=>{
  const P=await peers();const {x,r}=await plan1('op-rev');const s=sender();let live=true;
  const args={plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:async c=>({current:live,authority_ref:'auth-1',plan_digest:c.plan_digest}),clock:clock(3),transport:s.transport};
  live=false;const res=await P.A.sendOnce(args);
  assert.equal(res.reason,'AUTHORITY');assert.equal(res.send_right,'NOT_CONSUMED');assert.equal(res.submitted,undefined);assert.equal(s.calls.length,0);
});
sq('compensation stays outside the gate: no plan for it, and a delivered right is not reissued after cleanup',async()=>{
  const P=await peers();const {x,r}=await plan1('op-comp');const s=sender();
  await P.A.sendOnce({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:s.transport});
  observe(x,['docs/b.md']);await propose(x,'compensate','docs/b.md',withPayload(PAYLOAD));
  const make=o=>createDispatchPlan({...declared(x),payload:PAYLOAD,scope:'scope-1',owner:'B',authority_ref:'auth-3',nonce:newNonce(),...o});
  const comp=await make({});assert.equal(comp.state,'HOLD');assert.equal(comp.recovery_state,'COMPENSATE_DECLARED');
  const nonce=newNonce();observe(x,[],'committed',dg(settle(P,r,nonce).payload));await propose(x,'retry',A,withPayload(PAYLOAD));
  const next=await make({nonce,prior:r.plan,prior_authority_ref:'auth-1'});assert.equal(next.state,'PLAN_READY');
  const v=assess(P,{r1:r,r2:next},evidenceFor(P,r,next.plan));
  assert.equal(v.state,'HOLD');assert.equal(v.reason,'EVIDENCE_CONFLICT');assert.equal(s.calls.length,1);
});
test('parsePlan checks type and size before parsing',async()=>{
  const {r}=await plan1('op-size');assert.ok(parsePlan(r.plan));
  for(const bad of [undefined,null,1,{},Buffer.from(r.plan),' '.repeat(MAX_INPUT_BYTES+1)])assert.equal(parsePlan(bad),null);
});

// ---- Real processes: a separate connection per process on one store, and a killed sender. ----
const CHILD=fileURLToPath(new URL('./recovery-send-child.mjs',import.meta.url));
const children=new Set(); // none may outlive this file, whatever a test did
test.after(()=>{for(const p of children)p.kill('SIGKILL');});
function child(job){
  const p=spawn(process.execPath,[CHILD,job],{stdio:['ignore','pipe','inherit']});let out='';children.add(p);
  p.stdout.on('data',d=>{out+=d;});
  return {p,done:new Promise(z=>p.on('close',(code,signal)=>{children.delete(p);z({code,signal,out});}))};
}
async function childJob(P,ops,extra={}){
  const sends=[];
  for(const op of ops){const {x,r}=await plan1(op);sends.push({plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan)});}
  P.A.close();
  const log=join(P.d,'effects.log'),file=join(P.d,'job.json');
  writeFileSync(file,JSON.stringify({path:join(P.d,'A.db'),scope:'scope-1',log,sends,...extra}));
  return {file,sends,effects:()=>existsSync(log)?readFileSync(log,'utf8').split('\n').filter(Boolean):[]};
}
sq('two processes race on one store: one effect, one held, for every operation',{timeout:120000},async()=>{
  const P=await peers();const ops=Array.from({length:25},(_,i)=>'op-proc-'+i);
  // Both processes meet right before the right is consumed, once per operation; without that they may simply run one after the other.
  const j=await childJob(P,ops,{meet:mkdtempSync(join(P.d,'meet-')),parties:2});
  const res=(await Promise.all([child(j.file).done,child(j.file).done])).map(o=>{assert.equal(o.code,0);return JSON.parse(o.out);});
  ops.forEach((op,i)=>{
    const pair=res.map(r=>r[i]);assert.deepEqual(pair.map(v=>v.state).sort(),['HOLD','SENT'],op);
    assert.equal(pair.find(v=>v.state==='HOLD').reason,'RIGHT_UNAVAILABLE',op);
  });
  assert.deepEqual(j.effects().sort(),[...ops].sort());
});
sq('sender process killed after the effect: restart reports the spent right and never sends again',{timeout:60000},async()=>{
  const P=await peers();const j=await childJob(P,['op-kill'],{hangAfterSend:true});const c=child(j.file);
  let ended=null;c.done.then(o=>{ended=o;});
  while(!j.effects().length&&!ended)await new Promise(z=>setTimeout(z,20));
  assert.equal(ended,null,'the sender ended by itself before its effect: '+JSON.stringify(ended));
  c.p.kill('SIGKILL');await c.done;assert.equal(j.effects().length,1);
  P.A=await openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1'});const s=sender();
  const again=await P.A.sendOnce({...j.sends[0],authority:approve('auth-1'),clock:clock(4),transport:s.transport});
  assert.equal(again.reason,'RIGHT_UNAVAILABLE');assert.equal(again.right_state,'attempting');assert.equal(again.submitted,1);
  assert.equal(s.calls.length,0);assert.equal(j.effects().length,1);
  // the time at which the right was consumed survived the crash with the right
  assert.equal(JSON.parse(P.A.attestSender({plan:j.sends[0].plan,nonce:newNonce(),expires_at:100}).payload).consumed_at,3);
});

// ---- Findings of the 1.1.0-rc.0 review (issue #151). Each test fails on commit 01fec1ef. ----
const sqlite=async()=>(await import('node:sqlite')).DatabaseSync;
async function rawStore(P,id,fn){const D=await sqlite();const raw=new D(join(P.d,id+'.db'));raw.exec('PRAGMA journal_mode=TRUNCATE'); // Windows cannot delete a journal the peer has open
  try{return fn(raw);}finally{raw.close();}}
async function firstSend(P,op,o={}){
  const {x,r}=await plan1(op);const s=sender();
  return {r,s,args:{plan:r.plan,declared:declared(x),payload:PAYLOAD,grant:grant(P,r.plan),authority:approve('auth-1'),clock:clock(3),transport:s.transport,...o}};
}
sq('a spent right is on disk before the transport runs: the journal is truncated and synced, never just unlinked',async()=>{
  // DELETE mode with FULL does not sync the removal of the journal. After a power loss the old journal rolls the
  // spent right back and the same call sends again. TRUNCATE syncs the emptied journal inside the commit.
  const D=await sqlite();const real=D.prototype.exec;let seen=null;
  D.prototype.exec=function(sql){const r=real.call(this,sql);if(/PRAGMA/.test(sql))seen=['journal_mode','synchronous','fullfsync'].map(k=>this.prepare('PRAGMA '+k).get()[k]);return r;};
  let P;try{P=await peers();}finally{D.prototype.exec=real;}
  assert.deepEqual(seen,['truncate',3,1]);
  const f=await firstSend(P,'op-dur');let journal=null;
  await P.A.sendOnce({...f.args,transport:async()=>{const j=join(P.d,'A.db-journal');journal=existsSync(j)?statSync(j).size:'absent';}});
  assert.equal(journal,0);
});
sq('zero found counts only when the search ran past the fence, and the fence came after the send',async()=>{
  const P=await peers();const f=await firstSend(P,'op-cut',{clock:clock(7),transport:async()=>{throw new Error('lost');}});
  assert.equal((await P.A.sendOnce(f.args)).state,'SEND_UNKNOWN');
  const ask=(cutoff,fenced_at,o)=>inquire(P,f.r,newNonce(),{cutoff,extra:{...STOP,fenced_at},...o});
  for(const [cutoff,fenced_at,miss] of [[3,2,'fence_after_send'],[10,6,'fence_after_send'],[10,7,'fence_after_send'],[-1,8,'search_after_fence'],[7,8,'search_after_fence'],[8,8,'search_after_fence'],
    [9,undefined,'settlement_fenced_at'],[9,'8','settlement_fenced_at'],[9,null,'settlement_fenced_at']]){
    const v=inquire(P,f.r,newNonce(),{cutoff,extra:fenced_at===undefined?{sender_stopped:true,fenced:true}:{...STOP,fenced_at}});
    assert.equal(v.state,'HOLD');assert.deepEqual(v.missing,[miss],cutoff+'/'+fenced_at);assert.equal(v.settlement_digest,undefined);
  }
  assert.equal(ask(9,8).state,'REISSUE_CONFIRMED');
  // an effect that was found is never hidden behind the times
  assert.equal(ask(0,0,{found:[effect(parsePlan(f.r.plan).plan.payload_digest)]}).state,'NO_RESEND');
  // a right consumed by 1.1.0-rc.0 has no recorded time: the zero cannot be tied to the send
  await rawStore(P,'A',raw=>raw.exec('DROP TABLE sends'));
  P.A.close();P.A=await openPeer({path:join(P.d,'A.db'),id:'A',scope:'scope-1'});
  assert.deepEqual(ask(9,8).missing,['sender_consumed_at']);
});
sq('the send time and the evidence are judged while the store lock is held, not before waiting for it',async()=>{
  const D=await sqlite();const real=D.prototype.exec;
  let t=3,later=null; // the host clock moves on while sendOnce waits for the lock
  const waiting=async(to,fn)=>{later=to;D.prototype.exec=function(sql){if(sql==='BEGIN IMMEDIATE'&&later!==null){t=later;later=null;}return real.call(this,sql);};
    try{return await fn();}finally{D.prototype.exec=real;}};
  const P=await peers();const f=await firstSend(P,'op-lock',{clock:()=>t,transport:async()=>{throw new Error('lost');}});
  assert.equal((await waiting(7,()=>P.A.sendOnce(f.args))).state,'SEND_UNKNOWN');
  assert.equal(JSON.parse(P.A.attestSender({plan:f.r.plan,nonce:newNonce(),expires_at:100}).payload).consumed_at,7);
  assert.deepEqual(inquire(P,f.r,newNonce(),{cutoff:9,extra:{...STOP,fenced_at:5}}).missing,['fence_after_send']);
  // generation 2: evidence that expires during the wait is not used, and no right is spent
  const Q=await peers();const w=await world(Q,'op-lock2');const ev=evidenceFor(Q,w.r1,w.r2.plan);const s=sender();
  t=10;const early=await waiting(1000,()=>Q.C.voteClose({old:w.r1.plan,successor:w.r2.plan,...ev,clock:()=>t}));
  assert.equal(early.ok,false);assert.equal(early.reason,'EVIDENCE');assert.equal(early.ballot,undefined);
  const fence=closeAll(Q,w,ev).map(c=>c.ballot); // CLOSE first, then SEND
  const args={plan:w.r2.plan,declared:w.d2,payload:PAYLOAD,grant:['A','B'].map(i=>Q[i].voteSend(w.r2.plan).ballot),fence,
    old:w.r1.plan,evidence:ev,authority:approve('auth-2'),transport:s.transport,clock:()=>t};
  t=10;const v=await waiting(1000,()=>Q.B.sendOnce(args));
  assert.equal(v.reason,'EVIDENCE');assert.equal(v.send_right,'NOT_CONSUMED');assert.equal(s.calls.length,0);
  t=10;const c=await waiting('broken',()=>Q.B.sendOnce(args));assert.equal(c.reason,'CLOCK');assert.equal(s.calls.length,0);
  const thrower={get sender(){throw new Error('x');}};
  t=10;assert.equal((await Q.B.sendOnce({...args,evidence:thrower})).reason,'EVIDENCE');
  assert.equal((await Q.B.sendOnce(args)).state,'SENT');assert.equal(s.calls.length,1);
});
sq('every send needs a host clock, generation 1 included; nothing is consumed without one',async()=>{
  const P=await peers();const f=await firstSend(P,'op-clk');
  for(const bad of [undefined,3,()=>'3',()=>1.5,()=>2**53,()=>{throw new Error('x');}]){
    const v=await P.A.sendOnce({...f.args,clock:bad});assert.equal(v.reason,'CLOCK');assert.equal(v.send_right,'NOT_CONSUMED');
  }
  assert.equal(f.s.calls.length,0);assert.equal((await P.A.sendOnce(f.args)).state,'SENT');
});
sq('an interrupted init leaves an empty store, refused with a clear reason and never half-built',async()=>{
  const D=await sqlite();const path=join(storeDir(),'X.db');const real=D.prototype.prepare;
  D.prototype.prepare=function(sql){if(/INSERT INTO peer/.test(sql))throw new Error('interrupted');return real.call(this,sql);};
  try{await assert.rejects(openPeer({path,id:'X',scope:'scope-1',init:true}),/interrupted/);}finally{D.prototype.prepare=real;}
  const raw=new D(path);try{assert.equal(raw.prepare('SELECT count(*) n FROM sqlite_master').get().n,0);}finally{raw.close();}
  await assert.rejects(openPeer({path,id:'X',scope:'scope-1'}),/PEER_STORE_INVALID/);
  await assert.rejects(openPeer({path,id:'X',scope:'scope-1',init:true}),/PEER_EXISTS/); // still never overwritten
});
sq('a failing store gives HOLD or a refusal with the original cause, and sends nothing',async()=>{
  const P=await peers();const f=await firstSend(P,'op-sto');const other=await plan1('op-sto2');
  await rawStore(P,'A',raw=>raw.exec("CREATE TRIGGER a BEFORE INSERT ON rights BEGIN SELECT RAISE(ROLLBACK,'x'); END;CREATE TRIGGER b BEFORE INSERT ON votes BEGIN SELECT RAISE(ROLLBACK,'x'); END"));
  const v=await P.A.sendOnce(f.args);
  assert.equal(v.state,'HOLD');assert.equal(v.reason,'STORE_UNAVAILABLE');assert.equal(v.send_right,'UNKNOWN');assert.equal(v.store_error,'constraint failed'); // not "cannot rollback"
  const b=P.A.voteSend(other.r.plan);assert.equal(b.reason,'STORE_UNAVAILABLE');assert.equal(b.ballot,undefined);assert.equal(b.resend_allowed,false);
  assert.equal(f.s.calls.length,0);
  await rawStore(P,'A',raw=>raw.exec('DROP TRIGGER a;DROP TRIGGER b'));
  assert.equal((await P.A.sendOnce(f.args)).state,'SENT');assert.equal(f.s.calls.length,1); // repeating the call is safe
});
sq('a store locked by another connection is reported, not thrown',{timeout:30000},async()=>{
  const P=await peers();const f=await firstSend(P,'op-lck');const D=await sqlite();const raw=new D(join(P.d,'A.db'));raw.exec('BEGIN IMMEDIATE');
  let v;try{v=await P.A.sendOnce(f.args);}finally{raw.exec('ROLLBACK');raw.close();}
  assert.equal(v.reason,'STORE_UNAVAILABLE');assert.equal(v.store_error,'database is locked');assert.equal(f.s.calls.length,0);
  assert.equal((await P.A.sendOnce(f.args)).state,'SENT');
});
sq('right_state is what the store holds, also when the row vanished during the transport',async()=>{
  const P=await peers();const f=await firstSend(P,'op-van');
  const v=await P.A.sendOnce({...f.args,transport:()=>rawStore(P,'A',raw=>raw.exec('DELETE FROM rights'))});
  assert.equal(v.state,'SENT');assert.equal(v.right_state,'missing');assert.equal(v.resend_allowed,false);
  // the recorded time still proves that the right was used: it is not handed out or attested as unused again
  const again=await P.A.sendOnce(f.args);assert.equal(again.reason,'RIGHT_UNAVAILABLE');assert.equal(again.right_state,'missing');assert.equal(again.submitted,1);assert.equal(f.s.calls.length,0);
  assert.equal(P.A.attestSender({plan:f.r.plan,nonce:newNonce(),expires_at:100}),null);
});
sq('a ballot and a signed statement are read once: a value that changes between reads gains nothing',async()=>{
  const P=await peers();const f=await firstSend(P,'op-get',{transport:async()=>{throw new Error('lost');}});
  const [one]=f.args.grant;
  for(let k=1;k<6;k++){let n=0;const twin={get id(){return n++<k?'A':'B';},sig:one.sig};assert.equal((await P.A.sendOnce({...f.args,grant:[one,twin]})).reason,'GRANT_QUORUM',String(k));}
  assert.equal((await P.A.sendOnce(f.args)).state,'SEND_UNKNOWN');
  const nonce=newNonce();const honest=settle(P,f.r,nonce,{extra:{}}),forged=settle(P,f.r,nonce).payload; // the witness never signed the fence
  const ask=settlement=>assessEvidence({old:f.r.plan,nonce,sender:P.A.attestSender({plan:f.r.plan,nonce,expires_at:100}),settlement,pins:pinsOf(P),now:10});
  assert.equal(ask(honest).reason,'OLD_PATH_OPEN');
  for(let k=0;k<6;k++){let n=0;assert.equal(ask({get payload(){return n++<k?honest.payload:forged;},sig:honest.sig}).state,'HOLD',String(k));}
});
sq('POSIX: an existing store that other users can read is refused, because it holds the private key',{skip:!POSIX&&'POSIX only'},async()=>{
  const P=await peers();const path=join(P.d,'A.db');P.A.close();
  for(const mode of [0o640,0o604,0o644]){chmodSync(path,mode);await assert.rejects(openPeer({path,id:'A',scope:'scope-1'}),/PEER_PERMISSIONS/);}
  chmodSync(path,0o600);(await openPeer({path,id:'A',scope:'scope-1'})).close();
});
sq('opening a peer does not release a transaction this process holds on the same store',{skip:!POSIX&&'POSIX only',timeout:30000},async()=>{
  const P=await peers();const path=join(P.d,'A.db');const D=await sqlite();const raw=new D(path);
  const lock="const {DatabaseSync}=await import('node:sqlite');try{new DatabaseSync(process.argv[1]).exec('BEGIN IMMEDIATE');console.log('taken');}catch(e){console.log(e.message);}";
  const attempt=()=>spawnSync(process.execPath,['--input-type=module','-e',lock,path],{encoding:'utf8'}).stdout.trim();
  raw.exec('BEGIN IMMEDIATE'); // as another thread would while it consumes a right
  try{
    assert.equal(attempt(),'database is locked');
    const second=await openPeer({path,id:'A',scope:'scope-1'});
    assert.equal(attempt(),'database is locked');second.close();
    assert.equal(attempt(),'database is locked');
  }finally{raw.exec('ROLLBACK');raw.close();}
});
sq('a repeated vote or attestation writes again, so nothing is signed that is not on disk',async()=>{
  // The first commit may fail after the row became visible. A repeat that writes nothing would not sync it.
  const P=await peers();const {r}=await plan1('op-rep');const {r:r2}=await plan1('op-rep2');
  const version=()=>rawStore(P,'A',raw=>raw.prepare('PRAGMA user_version').get().user_version);
  const again=async fn=>{fn();const before=await version();assert.ok(fn());assert.equal(await version(),before+1);};
  await again(()=>P.A.voteSend(r.plan).ballot);
  await again(()=>P.A.attestSender({plan:r2.plan,nonce:newNonce(),expires_at:100}));
});
sq('a path is always a file: SQLite URIs and :memory: get no special meaning',async()=>{
  const d=storeDir();const cwd=process.cwd();
  try{
    process.chdir(d);
    for(const path of POSIX?['file:X.db',':memory:','file:Y.db?mode=memory']:['plain.db']){
      (await openPeer({path,id:'X',scope:'scope-1',init:true})).close();
      assert.ok(statSync(join(d,path)).size>0,path);if(POSIX)assert.equal(statSync(join(d,path)).mode&0o077,0);
      (await openPeer({path,id:'X',scope:'scope-1'})).close(); // durable: it opens again
    }
    assert.deepEqual(readdirSync(d).filter(f=>/^[XY]\.db/.test(f)),[]);
  }finally{process.chdir(cwd);}
});
sq('what was declared is read once: a change during the approval callback has no effect',async()=>{
  const P=await peers();const f=await firstSend(P,'op-dec');const live={...f.args.declared};
  const v=await P.A.sendOnce({...f.args,declared:live,authority:async c=>{live.anchor='{';return {current:true,authority_ref:'auth-1',plan_digest:c.plan_digest};}});
  assert.equal(v.state,'SENT');assert.equal(v.submitted,1);
});
sq('a store with another identity is refused unchanged',async()=>{
  const P=await peers();P.A.close();await rawStore(P,'A',raw=>raw.exec('DROP TABLE sends')); // as 1.1.0-rc.0 made it
  const before=readFileSync(join(P.d,'A.db'));
  await assert.rejects(openPeer({path:join(P.d,'A.db'),id:'B',scope:'scope-1'}),/PEER_IDENTITY/);
  assert.deepEqual(readFileSync(join(P.d,'A.db')),before);
});
