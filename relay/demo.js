// Synthetic local test only. Both operators share this machine and trust boundary.
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {generateKey} from './protocol.js';
import {newGatewayKey,openGateway} from './gateway.js';
import {once} from 'node:events';
const keys=await newGatewayKey();
const config=Buffer.from(await (await openGateway(keys)).publicKeyConfig).toString('base64');
const dir=mkdtempSync(join(tmpdir(),'rb-local-'));
const random=()=>randomBytes(32).toString('hex');
const children=[];
let exiting=false;
async function stop(code=0) {
  if(exiting) return;
  exiting=true;
  await Promise.all(children.map(async child=>{
    if(child.exitCode!==null || child.signalCode!==null) return;
    const done=once(child,'exit');
    child.kill();
    await done;
  }));
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
  process.exitCode=code;
}
for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>stop());
const base={ENTRY_TOKEN:random()};
for (const name of ['PATH','SystemRoot','TEMP','TMP','HOME','USERPROFILE']) {
  if(process.env[name]) base[name]=process.env[name];
}
function launch(script,env) {
  const child=spawn(process.execPath,[fileURLToPath(new URL(script,import.meta.url))],
    {cwd:dir,env:{...base,...env},windowsHide:true,stdio:'inherit'});
  children.push(child);
  child.once('exit',()=>stop(1));
}
console.log('Local demonstration only. Both processes share one machine. Use synthetic posts.');
writeFileSync(join(dir,'relay.pem'),generateKey(),{mode:0o600});
writeFileSync(join(dir,'gateway.private.json'),JSON.stringify(keys),{mode:0o600});
launch('./server.js',{PORT:'18787',ADMIN_KEY:random(),SQLITE_FILE:'demo.sqlite'});
launch('./entry-server.js',{ENTRY_PORT:'18790',PUBLISHER_URL:'http://127.0.0.1:18787',PUBLIC_CONFIG:config});
if (process.argv.includes('--temporary')) setTimeout(()=>stop(),180000).unref();
