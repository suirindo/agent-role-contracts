// Synthetic illustration. Never construct approvals or trust anchors from a caller's claims in production.
import { readFileSync } from 'node:fs';
import { describeTaskAction, validateTaskRecovery } from '@netsujo/agent-role-contracts/core';
const load = name => readFileSync(new URL('../' + name + '.json', import.meta.url), 'utf8');
const bundle = load('team');
const task = JSON.parse(load('task'));
const target = task.inputs.scope;
const operation_id = 'example-1';
const action = {schema_version:'0.3', kind:'apply', id:'update', parameters:{
  operation_id, target, previous:'origin', evidence:'origin', revision:0
}};
const {subject_digest} = await describeTaskAction(bundle,JSON.stringify(task),JSON.stringify(action));
const binding = {schema_version:'0.3',subject_digest,
  reviews:[{subject_digest, role_id:'reviewer',decision:'pass'}],
  human_approval:{subject_digest,role_id:'coordinator',decision:'approved'}};
const anchor = {profile:'recovery/0.1', operation_id, target, baseline:0, current:1,
  witness:'store', submitted:1, grants:[subject_digest]};
const receipt = {subject_digest,target,source:'gateway'};
const observation = {operation_id,subject_digest,source:'store',complete:true,
  status:'committed',revision:1,targets:['docs/other.md']};
const history = [{task,action,binding,receipt,observation,phase:'observed'}];
const report = await validateTaskRecovery(bundle,JSON.stringify(anchor),JSON.stringify(history));
console.log(JSON.stringify(report,null,2));
if (report.state !== 'REVIEW_COMPENSATION' || report.execution_authorized !== false ||
    !report.notices.includes('RECEIPT_CONFLICT')) process.exitCode=1;
