// Use a locally reviewed copy of this package and obtain PUBLIC_CONFIG
// separately from the publisher. This client does not route through Tor.
import {peerBaseUrl} from './protocol.js';
import {exchange} from './client.js';
import {createNetworkClient} from './network-client.js';
import {loadMesh} from './mesh.js';

async function main() {
  const mesh=await loadMesh();
  const base=process.env.ENTRY_URL ? peerBaseUrl(process.env.ENTRY_URL) : null;
  if (base?.hostname.match(/\.onion\.?$/)) throw Error();
  const config=process.env.PUBLIC_CONFIG;
  if (!mesh && (!base || !config || Buffer.from(config,'base64').length !== 76 || Buffer.from(config,'base64').toString('base64')!==config)) throw Error();
  const [, , action='read', arg] = process.argv;
  let payload;
  if (action==='read') payload={action,offset:Number(arg||0)};
  else if (action==='report' && /^[0-9a-f]{64}$/.test(arg)) payload={action,id:arg};
  else if (action==='post' && !arg) {
    if (process.stdin.isTTY) console.error('Enter one public post, then press Enter.');
    const {createInterface}=await import('node:readline');
    const lines=createInterface({input:process.stdin,terminal:false});
    for await(const text of lines) {payload={action,text}; break;}
  }
  if (!payload) throw Error();
  if (mesh && base && !mesh.doc.nodes.some(n=>n.entry===base.origin)) throw Error();
  if (mesh && !base && process.env.STAY_ON_ENTRY==='1') throw Error();
  const request=mesh ? await createNetworkClient({
    directory:mesh.doc,trust:mesh.trust,preferred:base?.origin,requireRead:false,
    allowSwitch:()=>process.env.ALLOW_SWITCH==='1' && process.env.STAY_ON_ENTRY!=='1',
    onChange:({entry})=>console.error('Selected entry',entry)
  }) : action=>exchange(action,config,new URL('/ohttp',base).href);
  const result=await request(payload);
  // Escape control and bidi characters before printing untrusted board text.
  console.log(JSON.stringify(result,null,2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'?'));
}
main().catch(()=>{
  console.error('Request unconfirmed. Check configuration and cooldown. Read the feed before retrying a post.');
  process.exitCode=1;
});
