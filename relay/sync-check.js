import assert from 'node:assert/strict';
import {once} from 'node:events';
import express from 'express';
import {generateKey,identity,TTL} from './protocol.js';
import {openStore} from './storage.js';
import {meshRoutes} from './mesh.js';
import {verifyProof} from './proof.js';

let time=1800000000000;
const now=()=>time;
const keys=[generateKey(),generateKey()];
const [a,b]=keys.map(identity);
const nodes=[a,b].map(({origin})=>({origin}));
const doc={network:'test',version:1,expires:time+3*TTL,nodes};
const mesh={...doc,fingerprint:'sync-check'};
const approved=new Set(nodes.map(n=>n.origin));
const servers=[],stores=[],routes=[];
const full=`/relay/v2/snapshot/${a.origin}`;
const delta=after=>`/relay/v4/delta/${a.origin}/${after}`;
let requests=[],corrupt=null,beforeFallback=null;

function monitor(req,res,next) {
  const entry={path:req.path,bytes:0};
  requests.push(entry);
  const {write,end,send}=res;
  function count(chunk,encoding) {
    if(chunk!=null && typeof chunk!=='function')
      entry.bytes+=typeof chunk==='string'
        ? Buffer.byteLength(chunk,typeof encoding==='string'?encoding:undefined)
        : chunk.byteLength;
  }
  res.write=function(chunk,encoding,...args) {
    count(chunk,encoding);
    return write.call(this,chunk,encoding,...args);
  };
  res.end=function(chunk,encoding,...args) {
    count(chunk,encoding);
    entry.status=this.statusCode;
    return end.call(this,chunk,encoding,...args);
  };
  res.send=function(body) {
    if(corrupt && req.path.startsWith('/relay/v4/delta/') &&
        (typeof body==='string' || Buffer.isBuffer(body))) {
      const raw=body.toString();
      const altered=raw.replace(JSON.stringify(corrupt.text),JSON.stringify('tampered post'));
      if(altered!==raw) {
        corrupt.injected=true;
        body=altered;
      }
    }
    return send.call(this,body);
  };
  if(corrupt && req.path===full) {
    beforeFallback=stores[1].snapshot(a.origin,now());
    beforeFallback.then(()=>next(),next);
  } else next();
}

try {
  for(const [i,node] of nodes.entries()) {
    const {origin}=node;
    const store=await openStore({
      sqlite:':memory:',origin,mesh,peers:[nodes[1-i].origin]
    });
    stores.push(store);
    const route=meshRoutes({doc,store,origin,pem:keys[i],now});
    routes.push(route);
    const app=express();
    if(i===0) app.use(monitor);
    route.mount(app);
    const server=app.listen(0,'127.0.0.1');
    servers.push(server);
    await once(server,'listening');
    node.url=`http://127.0.0.1:${server.address().port}`;
  }

  const [source,mirror]=stores;
  const [owner,replica]=routes;
  const publish=(text,created=now())=>source.publish(n=>a.post(text,created,n));
  const bytes={};

  async function sync(name,paths) {
    requests=[];
    assert.equal(await replica.sync(nodes[0]),a.origin);
    assert.deepEqual(requests.map(r=>r.path),paths,name);
    for(const r of requests) {
      assert.equal(r.status,200,r.path);
      assert.ok(r.bytes>0,r.path);
    }
    bytes[name]=requests.reduce((sum,r)=>sum+r.bytes,0);
    const expected=await owner.snapshot(a.origin);
    const actual=await replica.snapshot(a.origin);
    assert.ok(actual,name);
    assert.deepEqual(actual,expected,name);
    return actual;
  }

  const old=await publish('expiring post',time-TTL+10000);
  for(let i=1;i<500;i++) await publish(`Synthetic board post ${i} · bandwidth check`);
  const initial=await sync('initial',[full]);
  assert.equal(initial.events.length,500);
  assert.equal((await mirror.feed(time,1000)).length,500);

  time+=100;
  await sync('unchanged',[delta(initial.revision)]);

  time+=100;
  const added=await publish('One additional post');
  const updated=await sync('add',[delta(initial.revision)]);
  assert.equal(updated.events.length,501);
  assert.deepEqual(await mirror.get(added.id),added);

  time+=100;
  const removed=await source.remove(added.id,(n,e)=>a.remove(e,n),time);
  assert.ok(removed);
  const deleted=await sync('remove',[delta(updated.revision)]);
  assert.deepEqual(await mirror.get(added.id),removed);
  assert.equal((await mirror.feed(time,1000)).length,500);
  for(const name of ['unchanged','add','remove'])
    assert.ok(bytes[name]<bytes.initial/10,`${name} transferred too much data`);

  time+=100;
  const valid=await publish('Authentic fallback post');
  const prior=await mirror.snapshot(a.origin,time);
  corrupt={text:valid.text,injected:false};
  const recovered=await sync('corruptFallback',[delta(deleted.revision),full]);
  assert.ok(corrupt.injected,'Delta was not corrupted');
  assert.ok(beforeFallback);
  assert.deepEqual(await beforeFallback,prior,'Invalid delta changed mirror state');
  assert.deepEqual(await mirror.get(valid.id),valid);
  assert.ok(!recovered.events.some(e=>e.text==='tampered post'));
  corrupt=null;

  time=old.created+TTL;
  await Promise.all(stores.map(store=>store.sweep(time)));
  assert.equal(await mirror.get(old.id),null);
  assert.equal(await replica.snapshot(a.origin),null);
  const page=await replica.page(0);
  assert.ok(page.posts.length);
  assert.equal((await verifyProof(page.posts[0],doc.network,approved,time)).id,
    page.posts[0].event.id);

  requests=[];
  assert.equal(await replica.sync(nodes[0]),a.origin);
  const paths=requests.map(r=>r.path);
  assert.deepEqual(paths,[delta(recovered.revision)], 'Partial expiry must reconstruct the verified snapshot');
  assert.equal(requests.at(-1).status,200);
  assert.ok(requests.at(-1).bytes>0);
  bytes.partialExpiry=requests.reduce((sum,r)=>sum+r.bytes,0);
  const refreshed=await replica.snapshot(a.origin);
  assert.ok(refreshed);
  assert.deepEqual(refreshed,await owner.snapshot(a.origin));
  assert.equal(refreshed.events.length,recovered.events.length-1);
  assert.equal(await mirror.get(old.id),null);
  assert.deepEqual(await mirror.get(valid.id),valid);
  assert.deepEqual(await mirror.get(added.id),removed);
  assert.equal((await mirror.feed(time,1000)).length,500);

  console.log(JSON.stringify({ok:true,posts:500,bytes}));
} finally {
  await Promise.all(servers.map(server=>new Promise(resolve=>{
    server.close(resolve);
    server.closeAllConnections();
  })));
  await Promise.all(stores.map(store=>store.close()));
}
