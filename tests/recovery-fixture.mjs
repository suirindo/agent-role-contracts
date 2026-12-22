import {readFileSync} from 'node:fs';
import {describeTaskAction,validateTaskRecovery} from '@netsujo/agent-role-contracts/core';
export const bundle=readFileSync(new URL('../examples/team.json',import.meta.url),'utf8');
export const A='docs/a.md', B='docs/b.md';
export function start(operation_id='job-1',target=A){
  return {anchor:{profile:'recovery/0.1',operation_id,target,submitted:0,baseline:0,current:0,witness:'store',grants:[]},history:[]};
}
export async function propose(x,kind,target,change=()=>{}){
  const task=JSON.parse(readFileSync(new URL('../examples/task.json',import.meta.url)));
  task.inputs.scope=target;
  const {current:revision,operation_id,grants}=x.anchor;
  const evidence=x.history.length?(await check(x)).next_evidence:'origin';
  const action={schema_version:'0.3',kind,id:kind,parameters:{evidence,target,revision,operation_id,previous:grants.at(-1)||'origin'}};
  change(task,action);
  const d=await describeTaskAction(bundle,JSON.stringify(task),JSON.stringify(action));
  if(!d.valid)throw Error(JSON.stringify(d.errors));
  const subject_digest=d.subject_digest;
  const binding={schema_version:'0.3',subject_digest,reviews:[{subject_digest,role_id:'reviewer',decision:'pass'}],human_approval:{subject_digest,role_id:'coordinator',decision:'approved'}};
  grants.push(subject_digest);
  x.history.push({task,action,binding,phase:'proposed'});
  return subject_digest;
}
// A synthetic settlement digest. Real ones come from assessEvidence (see recovery-runtime.test.mjs).
export const SETTLED='sha256:'+'5'.repeat(64);
export function observe(x,targets,status='committed',settlement_digest=targets.length?undefined:SETTLED){
  const s=x.history.at(-1);
  x.anchor.submitted=x.history.length;
  s.phase='observed';
  s.observation={operation_id:x.anchor.operation_id,subject_digest:s.binding.subject_digest,
    source:'store',complete:true,status,revision:++x.anchor.current,targets,
    ...(settlement_digest===undefined?{}:{settlement_digest})};
}
export const check=x=>validateTaskRecovery(bundle,JSON.stringify(x.anchor),JSON.stringify(x.history));
