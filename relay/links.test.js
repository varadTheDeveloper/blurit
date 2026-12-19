import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createECDH,sign} from 'node:crypto';
import express from 'express';
import {generateKey,identity} from './protocol.js';
import {openCardPayload,openFromCards} from './open-network.js';
import {createLinks} from './links.js';
import {openStore} from './storage.js';
import {meshRoutes} from './mesh.js';
import {verifyProof} from './proof.js';
import {createNetworkClient} from './network-client.js';

const NETWORK='public-board';
const LINK='/relay/v3/link';
const MINUTE=60_000;
const RENEW=2*MINUTE;
const EXPIRE=12*MINUTE;

function publisher(name,network=NETWORK) {
  const pem=generateKey();
  const signer=identity(pem);
  const gateway=createECDH('prime256v1');
  gateway.generateKeys();
  const config=Buffer.concat([
    Buffer.from('004a010010','hex'),
    gateway.getPublicKey(),
    Buffer.from('000400010001','hex')
  ]);
  assert.equal(config.length,76);
  const card={
    v:3,network,origin:signer.origin,
    url:`https://publisher.${name}.net`,
    entry:`https://entry.${name}.net`,
    config:config.toString('base64')
  };
  card.sig=sign(null,openCardPayload(card),pem).toString('base64url');
  return {pem,signer,card,origin:card.origin,url:card.url};
}

function fixture(t) {
  let time=1_800_000_000_000;
  const clock=()=>time;
  const advance=ms=>{time+=ms;};
  const sites=new Map();
  const calls=[];
  const servers=[];
  const stores=[];

  t.after(async()=>{
    await Promise.all(servers.map(server=>new Promise(resolve=>{
      server.close(resolve);
      server.closeAllConnections?.();
    })));
    for(const store of stores) await store.close();
  });

  async function request(from,base,path,{post,expectedIP}={}) {
    const to=sites.get(base);
    assert.ok(to,`Unmapped publisher ${base}`);
    assert.match(path,/^\/relay\//);
    if(expectedIP!==undefined && expectedIP!==to.ip)
      throw Error('Callback IP mismatch');
    if(to.offline) throw Error('Publisher offline');

    const headers={'X-Blurit-Address':from.ip};
    if(post!==undefined) headers['Content-Type']='application/json';
    return fetch(to.local+path,{
      method:post===undefined?'GET':'POST',
      headers,
      body:post===undefined?undefined:JSON.stringify(post),
      redirect:'error'
    });
  }

  async function add(name,{
    seed=null,accept=true,blocked=[],network=NETWORK,mesh=false,
    keys=publisher(name,network)
  }={}) {
    const {pem,card,origin,url}=keys;
    const {directory:doc}=await openFromCards([card],clock());
    const site={
      ...keys,doc,ip:`8.8.4.${sites.size+1}`,
      changes:[],offline:false
    };
    assert.ok(!sites.has(url));
    sites.set(url,site);

    async function get(base,path,options={}) {
      calls.push({
        from:url,base,path,
        method:options.post===undefined?'GET':'POST',
        post:options.post,expectedIP:options.expectedIP
      });
      const response=await request(site,base,path,options);
      if(!response.ok) {
        await response.text();
        throw Error(`HTTP ${response.status}`);
      }
      return response.json();
    }

    const app=express();
    if(mesh) {
      site.store=await openStore({
        origin,peers:[],sqlite:':memory:',
        mesh:{...doc,fingerprint:'links-fixture',auto:true}
      });
      stores.push(site.store);
      site.routes=meshRoutes({
        doc,store:site.store,origin,pem,now:clock,auto:true,get
      });
      site.routes.mount(app);
    }

    site.links=createLinks({
      doc,origin,seed,accept,blocked,clock,
      transport(base,path,options={}) {
        assert.equal(path,LINK);
        return get(base,path,options);
      },
      onChange(cards) {
        site.changes.push(structuredClone(cards));
        site.routes?.setPeers(cards);
      }
    });
    site.links.mount(app);
    const server=app.listen(0,'127.0.0.1');
    servers.push(server);
    await once(server,'listening');
    site.local='http://127.0.0.1:'+server.address().port;
    return site;
  }

  async function post(from,to,body) {
    const response=await request(from,to.url,LINK,{post:body});
    await response.text();
    return response.status;
  }

  return {add,clock,advance,calls,request,post};
}

function membership(site,...others) {
  const byOrigin=(a,b)=>a.origin.localeCompare(b.origin);
  assert.deepEqual(
    [...site.links.peers()].sort(byOrigin),
    others.map(other=>other.card).sort(byOrigin)
  );
  assert.equal(site.links.status().connected,others.length>0);
  assert.equal(site.links.status().peers,others.length);
}

function changed(site,...others) {
  const cards=site.changes.at(-1);
  assert.ok(cards);
  assert.deepEqual(
    [...cards].sort((a,b)=>a.origin.localeCompare(b.origin)),
    [site,...others].map(s=>s.card).sort((a,b)=>a.origin.localeCompare(b.origin))
  );
}

async function rejected(status) {
  const code=await status;
  assert.ok(code>=400 && code<500,`Expected rejection, received HTTP ${code}`);
}

test('opt-in handshake creates reciprocal links and renews without membership churn',async t=>{
  const {add,clock,advance,calls,request}=fixture(t);
  const a=await add('first');
  const b=await add('second',{seed:a.url});
  membership(a);
  membership(b);

  for(const [site,seed] of [[a,null],[b,a.url]]) {
    const response=await request(site===a?b:a,site.url,LINK);
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{v:1,card:site.card,seed,accept:true});
  }

  await a.links.tick();
  assert.deepEqual(calls,[]);
  const birth=clock();
  const before=[a.changes.length,b.changes.length];
  await b.links.tick();

  assert.deepEqual(calls.map(c=>[c.from,c.method,c.base,c.path]),[
    [b.url,'GET',a.url,LINK],
    [b.url,'POST',a.url,LINK],
    [a.url,'GET',b.url,LINK]
  ]);
  assert.deepEqual(calls[1].post,{card:b.card,target:a.origin});
  assert.equal(calls[2].expectedIP,b.ip);
  membership(a,b);
  membership(b,a);
  changed(a,b);
  changed(b,a);
  assert.equal(a.changes.length,before[0]+1);
  assert.equal(b.changes.length,before[1]+1);

  advance(RENEW-1);
  await b.links.tick();
  assert.equal(calls.length,3);
  advance(1);
  await b.links.tick();
  assert.equal(clock(),birth+RENEW);
  assert.deepEqual(calls.slice(3).map(c=>c.method),['GET','POST','GET']);
  assert.equal(calls.at(-1).expectedIP,b.ip);
  assert.equal(a.changes.length,before[0]+1);
  assert.equal(b.changes.length,before[1]+1);

  advance(EXPIRE-RENEW);
  await a.links.tick();
  membership(a,b);
  advance(RENEW-1);
  await a.links.tick();
  membership(a,b);

  advance(1);
  await a.links.tick();
  membership(a);
  changed(a);
  assert.equal(a.changes.length,before[0]+2);

  a.offline=true;
  await b.links.tick();
  membership(b);
  changed(b);
  assert.equal(b.changes.length,before[1]+2);
});

test('sync status tracks fresh verified feeds on each side and resets on expiry',async t=>{
  const {add,advance}=fixture(t);
  const a=await add('first');
  const b=await add('second',{seed:a.url});
  const c=await add('third',{seed:b.url});
  await b.links.tick();
  await c.links.tick();
  assert.equal(a.links.status().synced,false);
  a.links.recordSync(a.links.peers()[0]);
  assert.equal(a.links.status().synced,true);
  b.links.recordSync(b.links.peers().find(peer=>peer.url===c.url));
  assert.equal(b.links.status().synced,false);
  const old=b.links.peers().find(peer=>peer.url===a.url);
  b.links.recordSync(old);
  assert.equal(b.links.status().synced,true);
  advance(2*MINUTE);
  assert.equal(b.links.status().synced,false);
  advance(EXPIRE);
  assert.equal(a.links.status().connected,false);
  await a.links.tick();
  await b.links.tick();
  b.links.recordSync(old);
  assert.equal(b.links.status().synced,false);
});

test('an expired link can be established again',async t=>{
  const {add,advance}=fixture(t);
  const a=await add('first');
  const b=await add('second',{seed:a.url});
  await b.links.tick();
  membership(a,b);
  a.offline=true;
  advance(EXPIRE+1);
  await a.links.tick();
  await b.links.tick();
  membership(a);
  membership(b);

  a.offline=false;
  advance(RENEW);
  await b.links.tick();
  membership(a,b);
  membership(b,a);
  changed(a,b);
  changed(b,a);
});

test('a seed never introduces its other publishers to a joiner',async t=>{
  const {add,calls,request}=fixture(t);
  const a=await add('first');
  const b=await add('second',{seed:a.url});
  const c=await add('third',{seed:a.url});
  await b.links.tick();
  calls.length=0;
  await c.links.tick();

  membership(a,b,c);
  membership(b,a);
  membership(c,a);
  changed(a,b,c);
  changed(c,a);
  assert.ok(calls.every(call=>call.from!==b.url && call.base!==b.url));

  const response=await request(c,a.url,LINK);
  assert.deepEqual(await response.json(),{
    v:1,card:a.card,seed:null,accept:true
  });
});

test('malformed, unsigned, foreign and mistargeted requests never trigger callbacks',async t=>{
  const {add,calls,post}=fixture(t);
  const a=await add('first');
  const b=await add('second',{seed:a.url});
  const foreign=publisher('foreign','other-board');
  const target=a.origin;
  const card=b.card;
  const before=a.changes.length;

  for(const body of [
    {},
    {target},
    {card},
    {card,target:b.origin},
    {card,target:'invalid'},
    {card:null,target},
    {card:{...card,sig:''},target},
    {card:{...card,sig:a.card.sig},target},
    {card:{...card,url:'https://publisher.changed.net'},target},
    {card:{...card,config:a.card.config},target},
    {card:{...card,extra:true},target},
    {card:foreign.card,target},
    {card:a.card,target}
  ]) {
    await rejected(post(b,a,body));
    assert.deepEqual(calls,[]);
    membership(a);
  }
  assert.equal(a.changes.length,before);
});

test('a valid card cannot introduce a publisher that chose another seed',async t=>{
  const {add,calls,post}=fixture(t);
  const a=await add('first');
  const c=await add('third');
  const b=await add('second',{seed:c.url});

  await rejected(post(b,a,{card:b.card,target:a.origin}));
  assert.equal(calls.length,1);
  assert.equal(calls[0].base,b.url);
  assert.equal(calls[0].method,'GET');
  assert.equal(calls[0].expectedIP,b.ip);
  membership(a);
  membership(b);
  membership(c);
});

test('a publisher without a seed has not opted into a reciprocal callback',async t=>{
  const {add,calls,post}=fixture(t);
  const a=await add('first');
  const b=await add('second');
  await rejected(post(b,a,{card:b.card,target:a.origin}));
  assert.equal(calls.length,1);
  assert.equal(calls[0].expectedIP,b.ip);
  membership(a);
  membership(b);
});

test('callback address must match the public address of the POST sender',async t=>{
  const {add,calls,post}=fixture(t);
  const a=await add('first');
  const b=await add('second',{seed:a.url});
  const c=await add('third');
  const before=a.changes.length;

  await rejected(post(c,a,{card:b.card,target:a.origin}));
  assert.equal(calls.length,1);
  assert.equal(calls[0].base,b.url);
  assert.equal(calls[0].expectedIP,c.ip);
  assert.notEqual(c.ip,b.ip);
  assert.equal(a.changes.length,before);
  membership(a);
  membership(b);
  membership(c);
});

test('callback must confirm the submitted signed identity at the same URL',async t=>{
  const {add,calls,post}=fixture(t);
  const a=await add('first');
  const b=await add('second',{seed:a.url});
  const impostor=publisher('second');
  assert.equal(impostor.url,b.url);
  assert.notEqual(impostor.origin,b.origin);

  await rejected(post(b,a,{card:impostor.card,target:a.origin}));
  assert.equal(calls.length,1);
  assert.equal(calls[0].expectedIP,b.ip);
  membership(a);
  membership(b);
});

test('disabled seed advertises refusal and performs no callbacks',async t=>{
  const {add,calls,post,request}=fixture(t);
  const a=await add('first',{accept:false});
  const b=await add('second',{seed:a.url});
  const response=await request(b,a.url,LINK);
  assert.deepEqual(await response.json(),{
    v:1,card:a.card,seed:null,accept:false
  });

  await b.links.tick();
  assert.deepEqual(calls.map(c=>[c.method,c.base]),[['GET',a.url]]);
  await rejected(post(b,a,{card:b.card,target:a.origin}));
  assert.equal(calls.length,1);
  membership(a);
  membership(b);
});

test('a blocked incoming identity is rejected before callback',async t=>{
  const {add,calls,post}=fixture(t);
  const keys=publisher('second');
  const a=await add('first',{blocked:[keys.origin]});
  const b=await add('second',{keys,seed:a.url});

  await rejected(post(b,a,{card:b.card,target:a.origin}));
  assert.deepEqual(calls,[]);
  membership(a);
  await b.links.tick();
  assert.ok(!calls.some(c=>c.from===a.url));
  membership(a);
  membership(b);
});

test('a blocked seed identity cannot acquire a reciprocal link',async t=>{
  const {add,calls}=fixture(t);
  const a=await add('first');
  const b=await add('second',{seed:a.url,blocked:[a.origin]});
  await b.links.tick();
  assert.deepEqual(calls.map(c=>[c.method,c.base]),[['GET',a.url]]);
  membership(a);
  membership(b);
});

test('the default publisher must match the built-in identity before any POST',async t=>{
  const {add,calls}=fixture(t);
  const keys=publisher('substitute');
  keys.url=keys.card.url='https://publisher.blurit.space';
  keys.card.entry='https://blurit.space';
  keys.card.sig=sign(null,openCardPayload(keys.card),keys.pem).toString('base64url');
  const seed=await add('substitute',{keys});
  const joiner=await add('joiner',{seed:seed.url});
  await joiner.links.tick();
  membership(joiner);
  membership(seed);
  assert.deepEqual(calls.map(c=>c.method),['GET']);
});

test('a seed GET cannot substitute a signed card for another publisher URL',async t=>{
  const {add,calls}=fixture(t);
  const a=await add('first');
  const wrong=await add('wrong');
  const b=await add('second',{seed:a.url});
  // Simulate the configured seed serving another publisher's valid response.
  a.local=wrong.local;
  await b.links.tick();
  assert.deepEqual(calls.map(c=>[c.method,c.base]),[['GET',a.url]]);
  membership(a);
  membership(b);
  membership(wrong);
});

test('a foreign-network seed cannot receive a join request',async t=>{
  const {add,calls}=fixture(t);
  const a=await add('first',{network:'other-board'});
  const b=await add('second',{seed:a.url});
  await b.links.tick();
  assert.deepEqual(calls.map(c=>[c.method,c.base]),[['GET',a.url]]);
  membership(a);
  membership(b);
});

test('capacity preserves existing members and makes room after expiry',async t=>{
  const {add,advance}=fixture(t);
  const a=await add('first');
  const admitted=[];
  let refused;

  // An open directory holds at most sixteen cards including the publisher.
  for(let i=0;i<16;i++) {
    const b=await add(`joiner${i}`,{seed:a.url});
    await b.links.tick();
    if(!b.links.peers().length) {
      refused=b;
      break;
    }
    admitted.push(b);
    membership(b,a);
    membership(a,...admitted);
  }
  assert.equal(admitted.length,15);
  assert.ok(refused,'Expected a bounded dynamic membership');
  membership(a,...admitted);
  membership(refused);
  changed(a,...admitted);

  advance(RENEW);
  await admitted[0].links.tick();
  membership(a,...admitted);
  membership(admitted[0],a);

  advance(EXPIRE+1);
  await a.links.tick();
  membership(a);
  await refused.links.tick();
  membership(a,refused);
  membership(refused,a);
});

test('reciprocal publishers exchange verified posts and revoke cached peer visibility',async t=>{
  const {add,clock,calls}=fixture(t);
  const a=await add('first',{mesh:true});
  const b=await add('second',{seed:a.url,mesh:true});

  const publish=(site,text)=>
    site.store.publish(n=>site.signer.post(text,clock(),n));
  const x=await publish(a,'Published at A');
  const y=await publish(b,'Published at B');

  for(const [site,own,other] of [[a,x,b],[b,y,a]]) {
    const page=await site.routes.page(0);
    assert.deepEqual(page.posts.map(p=>p.event.id),[own.id]);
    assert.ok(Array.isArray(page.readOrigins));
    assert.ok(!page.readOrigins.includes(other.origin));
  }

  await b.links.tick();
  membership(a,b);
  membership(b,a);
  changed(a,b);
  changed(b,a);

  calls.length=0;
  assert.equal(await a.routes.sync(b.card),b.origin);
  assert.equal(await b.routes.sync(a.card),a.origin);
  assert.deepEqual(calls.map(c=>[c.from,c.base,c.path]),[
    [a.url,b.url,'/relay/v2/snapshot/'+b.origin],
    [b.url,a.url,'/relay/v2/snapshot/'+a.origin]
  ]);

  const approved=new Set([a.origin,b.origin]);
  for(const [site,other,remote] of [[a,b,y],[b,a,x]]) {
    const page=await site.routes.page(0);
    assert.ok(page.readOrigins.includes(other.origin));
    assert.equal(page.posts.length,2);
    assert.deepEqual(
      new Set(page.posts.map(p=>p.event.id)),
      new Set([x.id,y.id])
    );
    const item=page.posts.find(p=>p.event.id===remote.id);
    const verified=await verifyProof(item,NETWORK,approved,clock());
    assert.equal(verified.origin,other.origin);
    assert.equal(verified.text,remote.text);
    const options={
      ...await openFromCards([site.card],clock()), preferred:site.card.entry,clock,
      send:async()=>({...page,version:1})
    };
    const request=await createNetworkClient({...options,readPeers:true});
    const read=await request({action:'read',offset:0});
    assert.equal(read.posts.length,2);
    const fixed=await createNetworkClient(options);
    await assert.rejects(fixed({action:'read',offset:0}));
    const invalid=await createNetworkClient({...options,readPeers:true,send:async()=>({
      ...page,version:1,posts:[{...item,event:{...item.event,text:'tampered'}}]
    })});
    await assert.rejects(invalid({action:'read',offset:0}));
    assert.ok(await site.routes.snapshot(other.origin));
  }

  // Revoke while the imported snapshot and its cached proof are still fresh.
  a.routes.setPeers([a.card]);
  const revoked=await a.routes.page(0);
  assert.ok(!revoked.readOrigins.includes(b.origin));
  assert.deepEqual(revoked.posts.map(p=>p.event.id),[x.id]);
  assert.equal(await a.routes.snapshot(b.origin),null);
  calls.length=0;
  await a.routes.sync(b.card);
  assert.deepEqual(calls,[]);
  assert.deepEqual((await a.routes.page(0)).posts.map(p=>p.event.id),[x.id]);

  // Local revocation does not change the other publisher's membership.
  const remaining=await b.routes.page(0);
  assert.ok(remaining.readOrigins.includes(a.origin));
  assert.ok(remaining.posts.some(p=>p.event.id===x.id));
});

test('a signed removal withdraws the linked copy after the next pull',async t=>{
  const {add,clock,advance}=fixture(t);
  const a=await add('first',{mesh:true});
  const b=await add('second',{seed:a.url,mesh:true});
  await b.links.tick();
  const post=await b.store.publish(n=>b.signer.post('Temporary public post',clock(),n));
  await a.routes.sync(b.card);
  assert.equal((await a.routes.page(0)).posts[0].event.id,post.id);
  advance(25_000);
  await b.store.remove(post.id,(seq,event)=>b.signer.remove(event,seq),clock());
  await a.routes.sync(b.card);
  assert.deepEqual((await a.routes.page(0)).posts,[]);
});

test('link expiry propagates to mesh read origins through onChange',async t=>{
  const {add,advance}=fixture(t);
  const a=await add('first',{mesh:true});
  const b=await add('second',{seed:a.url,mesh:true});
  await b.links.tick();
  assert.ok((await a.routes.page(0)).readOrigins.includes(b.origin));
  assert.ok((await b.routes.page(0)).readOrigins.includes(a.origin));

  a.offline=true;
  advance(EXPIRE+1);
  await a.links.tick();
  await b.links.tick();
  membership(a);
  membership(b);
  changed(a);
  changed(b);
  assert.ok(!(await a.routes.page(0)).readOrigins.includes(b.origin));
  assert.ok(!(await b.routes.page(0)).readOrigins.includes(a.origin));
});
