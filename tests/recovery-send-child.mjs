// Child process for recovery-runtime.test.mjs: opens the owner store on its own connection and sends once.
import {appendFileSync,readFileSync} from 'node:fs';
import {openPeer} from '@netsujo/agent-role-contracts/runtime/recovery';
const job=JSON.parse(readFileSync(process.argv[2],'utf8'));
const peer=await openPeer({path:job.path,id:'A',scope:job.scope});
const result=await peer.sendOnce({...job.args,
  authority:async c=>({current:true,authority_ref:'auth-1',plan_digest:c.plan_digest}),
  transport:async(body,meta)=>{
    appendFileSync(job.log,meta.idempotency_key+'\n');
    if(job.hangAfterSend)await new Promise(z=>setTimeout(z,120000)); // the parent kills this process here
  }});
peer.close();
process.stdout.write(JSON.stringify(result));
