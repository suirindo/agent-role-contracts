// Child process for recovery-runtime.test.mjs: opens the owner store on its own connection and makes each send of the job once.
import {appendFileSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {openPeer} from '@netsujo/agent-role-contracts/runtime/recovery';
const job=JSON.parse(readFileSync(process.argv[2],'utf8'));
const peer=await openPeer({path:job.path,id:'A',scope:job.scope});
// Wait until every process of the job stands at the same point: the last callback before the right is consumed.
function meet(round){
  writeFileSync(join(job.meet,round+'-'+process.pid),'');
  const until=Date.now()+20000;
  while(readdirSync(job.meet).filter(f=>f.startsWith(round+'-')).length<job.parties)if(Date.now()>until)throw new Error('the other process never came');
}
const results=[];
for(const [round,send] of job.sends.entries())results.push(await peer.sendOnce({...send,clock:()=>3,
  authority:async c=>{if(job.meet)meet(round);return {current:true,authority_ref:'auth-1',plan_digest:c.plan_digest};},
  transport:async(body,meta)=>{
    appendFileSync(job.log,meta.idempotency_key+'\n');
    if(job.hangAfterSend)await new Promise(z=>setTimeout(z,120000)); // the parent kills this process here
  }}));
peer.close();
process.stdout.write(JSON.stringify(results));
