import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {generateKey,identity,TTL} from './protocol.js';
import {openStore} from './storage.js';
import {meshRoutes} from './mesh.js';
import {verifyProof} from './proof.js';
import {verifySnapshot,signSnapshot} from './snapshots.js';

async function dbFor(t,pg){
  if(!pg) return {sqlite:':memory:'};
  const {Client}=await import('pg');
  const admin=new Client({connectionString:process.env.TEST_DATABASE_URL});
  await admin.connect();
  const name='rb2_'+randomBytes(10).toString('hex');
  await admin.query('CREATE SCHEMA '+name);
  const url=new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options','-c search_path='+name);
  return {postgres:url.href, async dispose() {
    try {await admin.query('DROP SCHEMA '+name+' CASCADE');}
    finally {await admin.end();}
  }};
}

for(const pg of [false,true])test('signed snapshot relay via a mirror · '+(pg?'PostgreSQL':'SQLite'),
 {skip:pg && !process.env.TEST_DATABASE_URL},async t=>{
  const db=await dbFor(t,pg);
  const pems=[generateKey(),generateKey(),generateKey()];
  const [a,b,c]=pems.map(identity);
  let time=1800000000000;
  const now=()=>time;
  const nodes=[a,b,c].map(n=>({origin:n.origin}));
  const doc={network:'test',version:1,expires:time+3*TTL,nodes};
  const mesh={...doc,fingerprint:'fixture'};
  const servers=[],stores=[],routes=[];
  t.after(async()=>{
    for(const server of servers) if(server.listening) await new Promise(resolve=>server.close(resolve));
    for(const store of stores) await store.close();
    await db.dispose?.();
  });
  for(const [i,{origin}] of nodes.entries()){
    const store=await openStore({...(i===1?db:{sqlite:':memory:'}),origin,mesh,peers:nodes.map(n=>n.origin).filter(o=>o!==origin)});
    stores.push(store);
    const r=meshRoutes({doc,store,origin,pem:pems[i],now});
    routes.push(r);
    const app=express(); r.mount(app);
    const server=app.listen(0,'127.0.0.1');
    await once(server,'listening');
    servers.push(server);
    nodes[i].url='http://127.0.0.1:'+server.address().port;
  }
  const [sa,sb,sc]=stores;
  const [ra,rb,rc]=routes;
  const approved=new Set(nodes.map(n=>n.origin));
  const put=text=>sa.publish(n=>a.post(text,now(),n));
  const x=await put('A'), y=await put('B'), z=await put('C');
  const original=await ra.snapshot(a.origin);
  const verify=copy=>verifySnapshot(copy,{origin:a.origin,network:'test',now:time});
  assert.throws(()=>verify({...original,revision:4}));
  assert.throws(()=>verify({...original,events:[x,z]}));
  assert.equal(await rb.sync(nodes[0]),a.origin);
  const first=await rb.page(0);
  assert.equal(first.posts.length,3);
  for (const item of first.posts) {
    assert.equal((await verifyProof(item,'test',approved,time)).id,item.event.id);
    await assert.rejects(verifyProof(item,'other',approved,time));
    await assert.rejects(verifyProof({...item,event:{...item.event,text:'altered'}},'test',approved,time));
    const bad=structuredClone(item); bad.proof.path[0]='A'.repeat(43);
    await assert.rejects(verifyProof(bad,'test',approved,time));
  }
  time+=500;
  await sa.remove(x.id,(n,e)=>a.remove(e,n),time);
  await rb.sync(nodes[0]);
  const fresh=await rb.snapshot(a.origin);
  assert.equal(fresh.events.find(e=>e.id===x.id).kind,'remove');
  await assert.rejects(sb.mergeSnapshot(original,time));
  assert.equal((await sb.get(x.id)).kind,'remove');
  const invalid=signSnapshot({network:'test',origin:a.origin,revision:5,events:[x,y,z],pem:pems[0],now:time});
  await assert.rejects(sb.mergeSnapshot(invalid,time));
  await new Promise(resolve=>servers[0].close(resolve));
  // C never reached A. Only B can supply the removal now.
  assert.equal(await rc.sync(nodes[0]),b.origin);
  assert.equal((await sc.get(x.id)).kind,'remove');
  assert.equal((await sc.feed(time)).length,2);
  assert.ok(await sc.hide(y.id,time));
  assert.equal((await rc.page(0)).posts.length,1);
  assert.equal(await rc.snapshot(a.origin),null);
  time+=120000;
  assert.deepEqual(await sb.feed(time),[]);
  assert.deepEqual(await sc.feed(time),[]);
  await assert.rejects(verifyProof(first.posts[0],'test',approved,time));
  assert.throws(()=>verify(fresh));
  // A site can still publish while foreign state is unavailable.
  await sb.publish(n=>b.post('local',time,n));
  assert.equal((await sb.feed(time))[0].text,'local');
  time+=TTL;
  for(const store of stores){await store.sweep(time);assert.deepEqual(await store.feed(time),[]);}
});

test('a sibling expiring does not invalidate proof of a different live post',async t=>{
  const pem=generateKey(),a=identity(pem),b=identity(generateKey());
  const doc={network:'partial',nodes:[a,b],version:1,expires:clock()+TTL};
  function clock(){return 1800000000000;}
  let instant=clock();
  const store=await openStore({origin:b.origin,peers:[a.origin],mesh:{...doc,fingerprint:'test'},sqlite:':memory:'});
  t.after(()=>store.close());
  const events=[a.post('old',instant-TTL+10,1),a.post('young',instant,2)];
  const head=signSnapshot({network:doc.network,origin:a.origin,revision:2,events,pem,now:instant});
  await store.mergeSnapshot(head,instant);
  instant+=10;
  await store.sweep(instant);
  assert.equal(await store.get(events[0].id),null);
  const r=meshRoutes({doc,store,origin:b.origin,now:()=>instant});
  assert.equal(await r.snapshot(a.origin),null);
  const {posts}=await r.page(0);
  assert.equal(posts.length,1);
  assert.equal((await verifyProof(posts[0],doc.network,new Set([a.origin]),instant)).text,'young');
  instant+=120000;
  assert.equal((await r.page(0)).posts.length,0);
});
