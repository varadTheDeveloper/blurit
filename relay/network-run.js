// Operator-side supervisor. Browser clients never query publisher discovery endpoints.
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {loadMesh} from './mesh.js';
const env=process.env;
const role=process.argv[2];
const file=name=>fileURLToPath(new URL(name,import.meta.url));
if (!['publisher','entry'].includes(role) || !env.TRUST_FILE || !env.DIRECTORY_FILE || !env.SEEDS_FILE)
  throw Error('Set TRUST_FILE, DIRECTORY_FILE and SEEDS_FILE and specify publisher or entry');
const stop=new AbortController();
let active, running;
for (const sig of ['SIGTERM','SIGINT']) process.once(sig,()=>stop.abort());

async function end() {
  if (!running) return;
  const {proc,done}=running;
  running=null;
  active=null;
  const timeout=setTimeout(()=>proc.kill('SIGKILL'),5000);
  proc.kill('SIGTERM');
  await done;
  clearTimeout(timeout);
}
async function refresh(){
  // The operator CLI takes an exclusive lock and verifies all votes before atomic rename.
  try {
    await promisify(execFile)(process.execPath,[file('operators.js'),'discover',
      env.TRUST_FILE,env.SEEDS_FILE,env.DIRECTORY_FILE],{windowsHide:true,timeout:9000});
  } catch {
    console.warn('Discovery failed. Using only the last valid directory.');
  }
  let next;
  try {next=await loadMesh();}
  catch {console.error('Missing or expired signed directory. Service paused.');await end();return;}
  if (next.doc.v===3) throw Error('Use node server.js or node entry-server.js for open networks');
  if (active && (next.doc.version<active.doc.version ||
      next.doc.version===active.doc.version && next.fingerprint!==active.fingerprint)) {
    console.error('Local rollback or conflicting version refused.');
    return;
  }
  if (next.doc.expires-Date.now()<86400000) console.warn('Directory expires within 24 hours. Obtain fresh votes.');
  if (running && active?.fingerprint===next.fingerprint) return;
  await end();
  if(stop.signal.aborted) return;
  const proc=spawn(process.execPath,[file(role==='publisher'?'server.js':'entry-server.js')],
    {stdio:'inherit',windowsHide:true});
  const done=new Promise(resolve=>proc.once('close',()=>{
    if(running?.proc===proc) {
      running=null;
      console.warn('Service exited. Retrying on the next directory check.');
    }
    resolve();
  }));
  running={proc,done};
  active=next;
  console.log('Using verified directory',next.doc.version);
}
try {
  while (!stop.signal.aborted) {
    await refresh();
    await sleep(60000,null,{signal:stop.signal}).catch(()=>{});
  }
} finally { await end(); }
