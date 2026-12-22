/** Experimental single-effect recovery evidence. No I/O, clock, or grants. */
import { canonical } from './schema.mjs';
import { read } from './validation.mjs';
import { validateTaskActionBinding } from './action-binding.mjs';
import { buildReport } from './report.mjs';
import { VERSION } from './version.mjs';

const record = properties => ({
  type:'object', properties, required:Object.keys(properties), additionalProperties:false
});
const id = {type:'string', pattern:'^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$'};
const digest = {type:'string',pattern:'^sha256:[a-f0-9]{64}$'};
const revision = {type:'integer',minimum:0};
const anchorSchema = record({
  profile:{const:'recovery/0.1'}, operation_id:id, target:id,
  submitted:{type:"integer",minimum:0,maximum:3},baseline:revision, current:revision, witness:id,
  grants:{type:'array',minItems:1,maxItems:3,uniqueItems:true,items:digest}
});
const observation = record({
  operation_id:id, subject_digest:digest, source:id, complete:{type:'boolean'},
  status:{enum:['committed','aborted','unknown']}, revision,
  targets:{type:'array',items:id,maxItems:16}
});
const step = record({
  task:{type:'object'}, action:{type:'object'}, binding:{type:'object'},
  phase:{enum:['proposed','submitted','observed']}
});
step.properties.receipt = record({subject_digest:digest, target:id, source:id});
// Digest of the settlement evidence behind a zero-effect observation. Declared here, verified by the host or ./runtime/recovery.
observation.properties.settlement_digest = digest;
step.properties.observation = observation;
const historySchema = {type:'array',minItems:1,maxItems:3,items:step};

function businessInput(step) {
  const {revision,previous,evidence,...parameters}=step.action.parameters;
  return canonical({task:step.task,parameters});
}

export async function validateTaskRecovery(bundleJson, anchorJson, historyJson) {
  const a = read(anchorJson,anchorSchema,'anchor');
  const h = read(historyJson,historySchema,'history');
  const notices = [];
  let next_evidence = null;
  let operation_id = null;
  function result(state, reason, path, errors=[]) {
    return buildReport(VERSION,'task-recovery',errors,{
      state,reason,path,operation_id,notices,
      next_evidence:state.startsWith('REVIEW_') ? next_evidence : null,
      approval_verified:false, execution_verified:false, freshness_verified:false,
      replay_protection_enforced:false, compensation_executed:false
    });
  }
  const invalid = (code,path) => result('INVALID',code,path,[{code,path,message:'Inconsistent recovery evidence'}]);
  const hold = (code,path) => result('HOLD',code,path,[{code,path,message:'Current evidence is insufficient'}]);
  const errors = [...a.errors,...h.errors];
  if(errors.length) return result('INVALID','RECOVERY_INPUT',errors[0].path,errors);
  const anchor = a.value;
  operation_id = anchor.operation_id;
  if(anchor.grants.length!==h.value.length) return hold('GRANT_COUNT','anchor/grants');
  let expected='apply', target=anchor.target, previous='origin', rev=anchor.baseline;

  for(const [i,s] of h.value.entries()) {
    const base='history/'+i;
    const last=i===h.value.length-1;
    const dispatched=i<anchor.submitted;
    if(dispatched!==(s.phase!=='proposed') || anchor.submitted>h.value.length)
      return hold('DISPATCH_CONFLICT',base+'/phase');
    const g=await validateTaskActionBinding(bundleJson,JSON.stringify(s.task),
      JSON.stringify(s.action),JSON.stringify(s.binding));
    if(!g.valid) return result('INVALID','BINDING_INVALID',base,g.errors.map(e=>({...e,path:base+'/'+e.path})));
    if(!s.binding.human_approval) return invalid('APPROVAL_REQUIRED',base+'/binding');
    if(g.subject_digest!==anchor.grants[i]) return invalid('GRANT_MISMATCH','anchor/grants/'+i);
    const p=s.action.parameters;
    if(s.action.kind!==expected || p.operation_id!==operation_id || p.previous!==previous ||
       p.evidence!==(next_evidence??"origin") || p.revision!==rev || s.task.inputs.scope!==target || p.target!==target)
      return invalid('STEP_MISMATCH',base+'/action');
    if(expected==='retry' && businessInput(s)!==businessInput(h.value[0]))
      return invalid('RETRY_INPUT_CHANGED',base+'/action/parameters');
    next_evidence=null;
    if(s.receipt && (s.receipt.subject_digest!==g.subject_digest || s.receipt.source===anchor.witness))
      return hold('RECEIPT_UNBOUND',base+'/receipt');
    if(s.phase!=='observed') {
      if(!last || s.observation || (s.phase==='proposed' && s.receipt))
        return invalid('PHASE_CONFLICT',base);
      if(anchor.current!==rev) return hold('STALE_REVISION','anchor/current');
      if(s.phase==='submitted') return hold('READBACK_REQUIRED',base+'/observation');
      return result(expected.toUpperCase()+'_DECLARED','BOUND_DECLARATION',base);
    }
    const o=s.observation;
    const path=base+'/observation';
    if(!o || !o.complete || o.status==='unknown') return hold('READBACK_REQUIRED',path);
    if(o.source!==anchor.witness || o.operation_id!==operation_id || o.subject_digest!==g.subject_digest)
      return hold('UNBOUND_OBSERVATION',path);
    if(o.revision!==rev+1 || (last && anchor.current!==o.revision))
      return hold('STALE_REVISION',path+'/revision');
    previous=g.subject_digest;
    rev=o.revision;
    if(o.status==='aborted') {
      if(s.receipt || o.targets.length || expected!=='apply') return hold('AMBIGUOUS_ABORT',path);
      if(!o.settlement_digest) return hold('SETTLEMENT_REQUIRED',path+'/settlement_digest');
      expected='retry';
    } else if(expected==='compensate') {
      if(o.targets.length || (s.receipt && s.receipt.target!==target))
        return hold('CLEANUP_UNCONFIRMED',path);
      if(!o.settlement_digest) return hold('SETTLEMENT_REQUIRED',path+'/settlement_digest');
      target=anchor.target;
      expected='retry';
    } else {
      if(o.targets.length!==1) return hold('AMBIGUOUS_EFFECT',path);
      const actual=o.targets[0];
      if(s.receipt && s.receipt.target!==actual) {
        notices.push('RECEIPT_CONFLICT');
        if(actual===target) return hold('CONFLICTING_SUCCESS',path);
      }
      if(actual===target) {
        if(!last) return invalid('AFTER_COMPLETION',base);
        return result('CONSISTENT','ONE_DECLARED_EFFECT',path);
      }
      if(expected!=='apply') return hold('RETRY_WRONG_EFFECT',path);
      target=actual;
      expected='compensate';
    }
    // The next G1 declaration binds to the exact prior read-back and receipt.
    try {
      const encoded=new TextEncoder().encode(canonical({profile:anchor.profile,
        witness:anchor.witness,observation:o,receipt:s.receipt??null}));
      const hash=await globalThis.crypto.subtle.digest('SHA-256',encoded);
      next_evidence='sha256:'+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
    } catch {return hold('DIGEST_UNAVAILABLE',path);}
    if(last) return expected==='retry'
      ? result('REVIEW_RETRY','CLEAN_READBACK',path)
      : result('REVIEW_COMPENSATION','WRONG_TARGET',path);
  }
}
