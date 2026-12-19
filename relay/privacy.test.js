import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {openStore} from './storage.js';
import {identity,generateKey,TTL} from './protocol.js';
import {createApp} from './app.js';
import {createEntry} from './entry.js';
import {gatewayRoute,newGatewayKey,openGateway} from './gateway.js';
import {exchange} from './client.js';

async function listen(t,handler) {
  const server = createServer(handler).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return 'http://127.0.0.1:'+server.address().port;
}

test('encrypted board actions, separation, replay protection and moderation',async t=>{
  const signer=identity(generateKey());
  const store=await openStore({origin:signer.origin,sqlite:':memory:'});
  t.after(()=>store.close());
  const gateway=await openGateway(await newGatewayKey());
  const config=Buffer.from(await gateway.publicKeyConfig).toString('base64');
  const token=randomBytes(32).toString('hex');
  const adminKey=randomBytes(32).toString('hex');
  let time=1800000059876;
  const now=()=>time;
  const privateGateway=gatewayRoute({gateway,token,store,signer,now});
  const app=createApp({store,signer,adminKey,now,privateGateway});
  const seen=[];
  const publisher=await listen(t,(req,res)=>{
    if (req.url==='/gateway') seen.push(req.headers);
    app(req,res);
  });
  const entry=createEntry({gateway:publisher+'/gateway',token,assets:new Map(),size:4224,cooldownMs:0,batchMs:20});
  const bodies=[],sizes=[];
  const edge=await listen(t,(req,res)=>{
    const chunks=[];
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>bodies.push(Buffer.concat(chunks)));
    res.on('finish',()=>sizes.push(res.getHeader('content-length')));
    req.headers['x-forwarded-for']='192.0.2.7';
    req.headers.cookie='test=private';
    req.headers['user-agent']='sentinel-browser';
    entry(req,res);
  });
  const call=(action,timestamp=now())=>exchange(action,config,edge+'/ohttp',timestamp);
  const text='Example public post 🚲';
  assert.deepEqual(await call({action:'post',text}),{ok:true});
  const {posts}=await call({action:'read',offset:0});
  assert.equal(posts[0].text,text);
  assert.equal(Date.parse(posts[0].created_at),Math.floor(time/60000)*60000);
  await call({action:'report',id:posts[0].id});
  await call({action:'post',text:'x'.repeat(500)});
  assert.equal(bodies.length,4);
  assert.ok(bodies.every(b=>b.length===4224 && !b.includes(text) && !b.includes('x'.repeat(50))));
  assert.ok(sizes[0]>32000 && sizes.every(n=>n===sizes[0]));
  assert.ok(seen.length===4 && seen.every(h=>!h.cookie && !h['x-forwarded-for'] && !h.forwarded && !h.referer && h['user-agent']!=='sentinel-browser'));
  const replay=body=>fetch(edge+'/ohttp',{method:'POST',headers:{'Content-Type':'message/ohttp-req'},body});
  await (await replay(bodies[0])).arrayBuffer();
  assert.equal((await store.feed(time)).length,2);
  const corrupt=Buffer.from(bodies[0]);
  corrupt[200]^=1;
  assert.equal((await replay(corrupt)).status,502);
  await assert.rejects(call({action:'post',text},time-240000));
  await assert.rejects(call({action:'post',text:'www.example.org'}));
  await assert.rejects(call({action:'post',text,user:'unknown'}));
  assert.equal((await store.feed(time)).length,2);
  assert.equal((await fetch(publisher+'/posts',{method:'POST'})).status,404);
  assert.equal((await fetch(edge+'/admin/posts')).status,404);
  assert.equal((await fetch(publisher+'/gateway',{method:'POST'})).status,401);
  const headers={'X-Admin-Key':adminKey};
  const flagged=await (await fetch(publisher+'/admin/posts',{headers})).json();
  assert.equal(flagged[0].id,posts[0].id);
  assert.equal((await fetch(publisher+'/admin/posts/'+posts[0].id+'/purge',{headers,method:'POST'})).status,200);
  assert.equal((await call({action:'read',offset:0})).posts.length,1);
  time+=TTL; await store.sweep(time);
  assert.deepEqual(await store.feed(time),[]);
  assert.deepEqual(await store.flagged(time),[]);
});

test('onion admission allows concurrent loopback clients and rejects proxy trust', async t=>{
  const gateway=await listen(t,(req,res)=>{
    res.setHeader('Content-Type','message/ohttp-res');
    res.end('synthetic');
  });
  const options={gateway,token:'test',assets:new Map(),size:3,batchMs:25,onionOnly:true};
  assert.throws(()=>createEntry({...options,localProxy:true}));
  const edge=await listen(t,createEntry(options));
  const send=async url=>{
    const r=await fetch(url+'/ohttp',{method:'POST',headers:{'Content-Type':'message/ohttp-req'},body:'abc'});
    await r.arrayBuffer();
    return r.status;
  };
  const codes=await Promise.all(Array.from({length:32},()=>send(edge)));
  assert.ok(codes.filter(n=>n===200).length>=24);
  assert.ok(codes.includes(429));
  const web=await listen(t,createEntry({...options,onionOnly:false}));
  assert.equal(await send(web),200);
  assert.equal(await send(web),429);
});

test('standalone local client pins publisher config and submits via the entry',async t=>{
  const {spawn}=await import('node:child_process');
  const signer=identity(generateKey());
  const store=await openStore({origin:signer.origin,sqlite:':memory:'});
  t.after(()=>store.close());
  const gateway=await openGateway(await newGatewayKey());
  const token=randomBytes(32).toString('hex');
  const privateGateway=gatewayRoute({gateway,token,store,signer});
  const publisher=await listen(t,createApp({store,signer,adminKey:'test',privateGateway}));
  const edge=await listen(t,createEntry({gateway:publisher+'/gateway',token,assets:new Map(),size:4224,cooldownMs:0,batchMs:0}));
  async function cli(action,config) {
    const p=spawn(process.execPath,['trusted-client.js',action],{windowsHide:true,
      env:{...process.env,ENTRY_URL:edge,PUBLIC_CONFIG:config}});
    let out='';
    p.stdout.on('data',b=>out+=b);
    const done=once(p,'close');
    p.stdin.end('Hello via CLI\n');
    const [code]=await done;
    return {code,out};
  }
  const pin=Buffer.from(await gateway.publicKeyConfig).toString('base64');
  const other=Buffer.from(await (await openGateway(await newGatewayKey())).publicKeyConfig).toString('base64');
  assert.equal((await cli('post',other)).code,1);
  assert.equal((await store.feed(Date.now())).length,0);
  assert.equal((await cli('post',pin)).code,0);
  assert.equal(JSON.parse((await cli('read',pin)).out).posts[0].text,'Hello via CLI');
});
