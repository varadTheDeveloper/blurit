import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openStore} from './storage.js';
import {identity,generateKey} from './protocol.js';
import {createApp} from './app.js';
import {createEntry} from './entry.js';
import {gatewayRoute,newGatewayKey,openGateway} from './gateway.js';

const mode=process.argv[2];
if(process.argv.length!==3 || !['--local','--live'].includes(mode)){
  console.error('Usage: node tor-smoke.js --local | --live');
  process.exit(2);
}

process.umask(0o077);
const live=mode==='--live';
const loopback='127.0.0.1';
const relay='https://entry.invalid/ohttp';
const originalFetch=globalThis.fetch;
const servers=[];
const children=new Set();
const controller=new AbortController();
const {signal}=controller;
const random=()=>randomBytes(32).toString('hex');
let dir,store,tor,edge,gatewayUrl,curlConfig;
let stage='initialization';
let stopping=false;
let exchanges=0;

function check(condition){
  if(!condition) throw Error('Smoke check failed');
}

function abort(){
  if(!signal.aborted) controller.abort();
}

for(const name of ['SIGINT','SIGTERM','SIGHUP']) process.on(name,abort);
const deadline=setTimeout(abort,live?360000:30000);

async function listen(handler){
  signal.throwIfAborted();
  const server=createServer(handler);
  servers.push(server);
  server.listen(0,loopback);
  await once(server,'listening',{signal});
  return `http://${loopback}:${server.address().port}`;
}

function launch(bin,args,stdio){
  signal.throwIfAborted();
  const child=spawn(bin,args,{
    cwd:dir,
    env:{PATH:process.env.PATH||'/usr/bin:/bin',HOME:dir,TMPDIR:dir,LC_ALL:'C'},
    stdio
  });
  children.add(child);
  child.once('close',()=>children.delete(child));
  return child;
}

async function terminate(child){
  if(child.exitCode!==null || child.signalCode!==null || !child.pid) return;
  const done=once(child,'close').catch(()=>{});
  child.kill('SIGTERM');
  const timer=setTimeout(()=>child.kill('SIGKILL'),3000);
  try{await done;}finally{clearTimeout(timer);}
}

async function startTor(){
  stage='Tor startup';
  check(process.platform==='linux');
  dir=await mkdtemp(join(tmpdir(),'blurit-tor-'));
  const config=join(dir,'torrc');
  const defaults=join(dir,'defaults');
  const service=join(dir,'service');
  await writeFile(defaults,'',{mode:0o600});
  await writeFile(config,[
    `DataDirectory "${join(dir,'data')}"`,
    `SocksPort ${loopback}:auto`,
    'ControlPort 0',
    'ClientOnly 1',
    'RunAsDaemon 0',
    'SafeLogging 1',
    'Log notice stdout',
    `HiddenServiceDir "${service}"`,
    'HiddenServiceVersion 3',
    `HiddenServicePort 80 ${loopback}:${new URL(edge).port}`,
    ''
  ].join('\n'),{mode:0o600});

  tor=launch(process.env.TOR_BIN||'tor',[
    '--defaults-torrc',defaults,'-f',config,
    '--__OwningControllerProcess',String(process.pid)
  ],['ignore','pipe','ignore']);

  let port,ready=false,log='';
  tor.on('error',abort);
  tor.once('close',()=>{if(!stopping) abort();});
  tor.stdout.setEncoding('utf8');
  tor.stdout.on('data',chunk=>{
    log=(log+chunk).slice(-16384);
    const match=log.match(/Socks listener listening on port (\d+)\b/i)
      ??log.match(/Opened Socks listener connection \(ready\) on 127\.0\.0\.1:(\d+)\b/i);
    if(match) port=Number(match[1]);
    if(/Bootstrapped 100%/.test(log)) ready=true;
  });

  stage='Tor bootstrap';
  const until=performance.now()+180000;
  while(!ready || !port){
    signal.throwIfAborted();
    check(performance.now()<until);
    await delay(250,undefined,{signal});
  }
  check(Number.isInteger(port) && port>0 && port<=65535);

  stage='temporary onion configuration';
  const host=(await readFile(join(service,'hostname'),'utf8')).trim();
  check(/^[a-z2-7]{56}\.onion$/.test(host));
  curlConfig=join(dir,'curl.conf');
  await writeFile(curlConfig,[
    `url = "http://${host}/ohttp"`,
    `socks5-hostname = "${loopback}:${port}"`,
    'noproxy = ""',
    ''
  ].join('\n'),{mode:0o600});
}

async function viaTor(body,requestSignal){
  signal.throwIfAborted();
  check(tor.exitCode===null && tor.signalCode===null);
  const child=launch('curl',[
    '--disable','--config',curlConfig,
    '--silent','--include','--http1.1',
    '--proto','=http','--max-redirs','0',
    '--connect-timeout','15','--max-time','22',
    '--max-filesize','65536',
    '--header','Content-Type: message/ohttp-req',
    '--header','Expect:',
    '--data-binary','@-'
  ],['pipe','pipe','ignore']);

  const combined=AbortSignal.any([signal,requestSignal]);
  const kill=()=>child.kill('SIGKILL');
  combined.addEventListener('abort',kill,{once:true});
  const chunks=[];
  let length=0;
  child.stdout.on('data',chunk=>{
    length+=chunk.length;
    if(length>73728) kill();
    else chunks.push(chunk);
  });
  child.stdin.on('error',()=>{});
  const done=once(child,'close');
  child.stdin.end(body);
  try{
    if(combined.aborted) kill();
    const [code]=await done;
    combined.throwIfAborted();
    check(code===0 && length<=73728);
    const raw=Buffer.concat(chunks);
    const split=raw.indexOf('\r\n\r\n');
    check(split>0 && split<=8192);
    const lines=raw.subarray(0,split).toString('latin1').split('\r\n');
    const status=lines.shift().match(/^HTTP\/1\.[01] (\d{3})\b/);
    check(status && Number(status[1])===200);
    const headers=new Headers();
    for(const line of lines){
      const i=line.indexOf(':');
      check(i>0);
      headers.append(line.slice(0,i),line.slice(i+1).trim());
    }
    const bytes=raw.subarray(split+4);
    check(headers.get('content-type')?.toLowerCase()==='message/ohttp-res');
    check(!headers.has('content-encoding'));
    check(bytes.length>0 && bytes.length<=65536);
    check(Number(headers.get('content-length'))===bytes.length);
    return new Response(bytes,{status:200,headers});
  }finally{
    combined.removeEventListener('abort',kill);
  }
}

async function transport(input,init){
  const request=new Request(input,init);
  signal.throwIfAborted();
  if(request.url===gatewayUrl){
    check(request.method==='POST');
    return originalFetch(request,{
      redirect:'error',
      signal:AbortSignal.any([signal,request.signal])
    });
  }
  check(request.url===relay && request.method==='POST');
  check(request.headers.get('content-type')?.toLowerCase()==='message/ohttp-req');
  const body=Buffer.from(await request.arrayBuffer());
  check(body.length===4224);
  check(!body.includes(synthetic));
  const response=live
    ?await viaTor(body,request.signal)
    :await originalFetch(edge+'/ohttp',{
      method:'POST',redirect:'error',
      headers:{'Content-Type':'message/ohttp-req'},body,
      signal:AbortSignal.any([signal,request.signal])
    });
  check(response.status===200);
  check(response.headers.get('content-type')?.toLowerCase()==='message/ohttp-res');
  exchanges++;
  return response;
}

const synthetic='Synthetic board test '+randomBytes(12).toString('hex');

async function run(){
  const signer=identity(generateKey());
  store=await openStore({origin:signer.origin,sqlite:':memory:'});
  const gateway=await openGateway(await newGatewayKey());
  const config=Buffer.from(await gateway.publicKeyConfig).toString('base64');
  const token=random();
  const privateGateway=gatewayRoute({gateway,token,store,signer});
  const publisher=await listen(createApp({
    store,signer,adminKey:random(),privateGateway
  }));
  gatewayUrl=publisher+'/gateway';
  edge=await listen(createEntry({
    gateway:gatewayUrl,token,assets:new Map(),
    size:4224,onionOnly:true,localProxy:false,batchMs:20
  }));

  if(live) await startTor();
  globalThis.fetch=transport;
  const {exchange}=await import('./client.js');
  const call=action=>exchange(action,config,relay);

  stage=live?'onion publication and encrypted read':'encrypted read';
  const until=performance.now()+(live?90000:0);
  let initial;
  for(;;){
    signal.throwIfAborted();
    try{
      initial=await call({action:'read',offset:0});
      break;
    }catch(error){
      if(!live || signal.aborted || performance.now()>=until) throw error;
      await delay(3000,undefined,{signal});
    }
  }
  check(Array.isArray(initial.posts) && initial.posts.length===0);

  stage='encrypted post';
  check((await call({action:'post',text:synthetic})).ok===true);

  stage='encrypted readback';
  const {posts}=await call({action:'read',offset:0});
  check(Array.isArray(posts) && posts.length===1);
  check(posts[0].text===synthetic && posts[0].id!=null);

  stage='encrypted report';
  await call({action:'report',id:posts[0].id});
  const flagged=await store.flagged(Date.now());
  check(flagged.length===1 && flagged[0].id===posts[0].id);
  check(exchanges>=4);
  signal.throwIfAborted();
}

async function cleanup(){
  stopping=true;
  clearTimeout(deadline);
  globalThis.fetch=originalFetch;
  await Promise.all([...children].map(terminate));
  await Promise.all(servers.map(server=>new Promise(resolve=>{
    server.close(resolve);
    server.closeAllConnections();
  })));
  try{
    if(store) await store.close();
  }finally{
    if(dir) await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}

try{
  await run();
}catch{
  process.exitCode=1;
  console.error(`FAIL: ${stage}${signal.aborted?' (interrupted or timed out)':''}.`);
}finally{
  try{
    await cleanup();
  }catch{
    process.exitCode=1;
    console.error('FAIL: temporary resource cleanup.');
  }
}
if(!process.exitCode){
  console.log(`PASS: ${live?'live Tor onion':'offline loopback'} encrypted read, post, readback and report.`);
}
