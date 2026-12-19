import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {generateKey,identity,TTL} from './protocol.js';
import {openStore} from './storage.js';
import {meshRoutes} from './mesh.js';
import {signSnapshot} from './snapshots.js';
import {verifyProof} from './proof.js';
import {merkleIndex,merkleRoot,merklePath} from './merkle.js';

const hash=value=>
  createHash('sha256').update(JSON.stringify(value),'utf8').digest('base64url');

function reference(events,index) {
  let level=events.map(event=>hash(['reblurit/leaf/2',event.sig]));
  const path=[];
  while(level.length>1) {
    path.push(level[index%2 ? index-1 : index+1]??level[index]);
    const next=[];
    for(let i=0;i<level.length;i+=2)
      next.push(hash(['reblurit/branch/2',level[i],level[i+1]??level[i]]));
    level=next;
    index=Math.floor(index/2);
  }
  return {root:level[0]??hash(['reblurit/empty/2']),path};
}

test('indexed Merkle roots and paths preserve the v2 protocol',()=>{
  for(const count of [0,1,2,3,5,7,8,9,31,32,33,999,1000]) {
    const events=Array.from({length:count},(_,i)=>({sig:`signature-${i}`}));
    const tree=merkleIndex(events);
    assert.equal(tree.count,count);
    assert.equal(tree.root,reference(events,0).root);
    assert.equal(merkleRoot(events),tree.root);
    for(const index of new Set([0,Math.floor(count/2),count-1])) {
      if(index<0 || index>=count) continue;
      const expected=reference(events,index).path;
      assert.equal(tree.positions.get(events[index].sig),index);
      assert.deepEqual(tree.path(index),expected);
      assert.deepEqual(merklePath(events,index),expected);
      const path=tree.path(index);
      path.push('mutated');
      assert.deepEqual(tree.path(index),expected);
    }
    for(const index of [-1,count,0.5,NaN,Infinity,'0']) {
      assert.throws(()=>tree.path(index),RangeError);
      assert.throws(()=>merklePath(events,index),RangeError);
    }
  }
});

test('indexed leaves retain signatures independently of event objects',()=>{
  const events=[{sig:'a',text:'private'},{sig:'b'},{sig:'a'}];
  const tree=merkleIndex(events);
  const expected=reference(events,2);
  events[0].sig='changed';
  events.length=0;
  assert.equal(tree.positions.get('a'),0);
  assert.equal(tree.root,expected.root);
  assert.deepEqual(tree.path(2),expected.path);
  assert.equal(JSON.stringify(tree).includes('private'),false);
});

async function fixture(t) {
  const pem=generateKey();
  const a=identity(pem);
  const localPem=generateKey();
  const b=identity(localPem);
  let time=1800000000000;
  const now=()=>time;
  const doc={
    network:'fast-proof',version:1,expires:time+3*TTL,
    nodes:[{origin:a.origin},{origin:b.origin}]
  };
  const store=await openStore({
    sqlite:':memory:',origin:b.origin,peers:[a.origin],
    mesh:{...doc,fingerprint:'fast-proof'}
  });
  t.after(()=>store.close());
  const reads={snapshot:0,leaves:0,checks:0};
  const counted={
    ...store,
    async snapshot(...args) {
      reads.snapshot++;
      return store.snapshot(...args);
    },
    async hasProof(...args) {
      reads.checks++;
      return store.hasProof(...args);
    },
    async proofLeaves(...args) {
      reads.leaves++;
      return store.proofLeaves(...args);
    }
  };
  const routes=meshRoutes({doc,store:counted,origin:b.origin,pem:localPem,now});
  const approved=new Set([a.origin,b.origin]);
  const verify=item=>verifyProof(item,doc.network,approved,time);
  async function merge(events,revision) {
    const head=signSnapshot({
      network:doc.network,origin:a.origin,revision,events,pem,now:time
    });
    await store.mergeSnapshot(head,time);
    return head;
  }
  return {a,b,store,routes,reads,now,doc,merge,verify,advance:ms=>{time+=ms;}};
}

test('warm imported pages avoid full snapshot reads across 1000 leaves',async t=>{
  const {a,now,merge,routes,reads,verify}=await fixture(t);
  const events=Array.from({length:1000},(_,i)=>a.post(`post ${i}`,now(),i+1));
  const head=await merge(events,events.length);
  const first=await routes.page(0);
  assert.equal(first.posts.length,10);
  assert.equal(first.more,true);
  assert.equal(reads.snapshot,1);
  assert.equal(reads.leaves,1);
  for(const offset of [10,20,500,990,0]) {
    const {posts,more}=await routes.page(offset);
    assert.equal(posts.length,10);
    assert.equal(more,offset<990);
    for(const item of posts) {
      assert.equal(item.proof.sig,head.sig);
      assert.equal(item.proof.count,1000);
      assert.equal(events[item.proof.index].sig,item.event.sig);
      assert.equal((await verify(item)).id,item.event.id);
    }
  }
  assert.equal(reads.snapshot,1);
  assert.equal(reads.leaves,1);
  assert.equal(reads.checks,5);
});

test('cached proofs follow replacement heads, removals and local hiding',async t=>{
  const {a,store,routes,reads,now,merge,verify,advance}=await fixture(t);
  const x=a.post('first',now(),1);
  const y=a.post('second',now(),2);
  const z=a.post('third',now(),3);
  const original=await merge([x,y,z],3);
  assert.equal((await routes.page(0)).posts.length,3);
  advance(500);
  const replacement=await merge([y,z,a.remove(x,4)],4);
  const page=await routes.page(0);
  assert.equal(page.posts.length,2);
  assert.equal(reads.snapshot,2);
  for(const item of page.posts) {
    assert.notEqual(item.event.id,x.id);
    assert.notEqual(item.proof.sig,original.sig);
    assert.equal(item.proof.sig,replacement.sig);
    assert.equal((await verify(item)).id,item.event.id);
  }
  assert.ok(await store.hide(y.id,now()));
  const visible=await routes.page(0);
  assert.equal(visible.posts.length,1);
  assert.equal((await verify(visible.posts[0])).id,z.id);
  assert.equal(reads.snapshot,2);
  assert.equal(await routes.snapshot(a.origin),null);
});

test('same revision with a newer signature replaces the cached proof',async t=>{
  const {a,now,merge,routes,advance,verify,reads}=await fixture(t);
  const events=[a.post('unchanged',now(),1)];
  const first=await merge(events,1);
  assert.equal((await routes.page(0)).posts[0].proof.sig,first.sig);
  advance(1000);
  const second=await merge(events,1);
  assert.notEqual(first.sig,second.sig);
  const {posts}=await routes.page(0);
  assert.equal(posts.length,1);
  assert.equal(posts[0].proof.sig,second.sig);
  assert.equal(posts[0].proof.issued,second.issued);
  assert.equal((await verify(posts[0])).text,'unchanged');
  assert.equal(reads.snapshot,2);
});

test('warm proofs survive sibling expiry and stop at head expiry',async t=>{
  const {a,now,store,routes,merge,advance,verify,reads}=await fixture(t);
  const old=a.post('old',now()-TTL+10,1);
  const young=a.post('young',now(),2);
  await merge([old,young],2);
  const before=await routes.page(0);
  assert.equal(before.posts.length,2);
  const proof=before.posts.find(item=>item.event.id===young.id).proof;
  advance(10);
  await store.sweep(now());
  assert.equal(await store.get(old.id),null);
  const after=await routes.page(0);
  assert.equal(after.posts.length,1);
  assert.deepEqual(after.posts[0].proof,proof);
  assert.equal((await verify(after.posts[0])).text,'young');
  assert.equal(reads.snapshot,1);
  assert.equal(await routes.snapshot(a.origin),null);
  const leaves=await routes.snapshot(a.origin,true);
  assert.deepEqual(leaves.events,[{sig:old.sig},{sig:young.sig}]);
  advance(119989);
  assert.equal((await routes.page(0)).posts.length,1);
  advance(1);
  assert.deepEqual(await routes.page(0),{posts:[],more:false});
  assert.equal(await routes.snapshot(a.origin,true),null);
  await assert.rejects(verify(after.posts[0]));
});

test('local proofs refresh after publication, removal and partial expiry',async t=>{
  const {b,store,routes,now,advance,verify}=await fixture(t);
  const old=await store.publish(n=>b.post('old',now()-TTL+10,n));
  const live=await store.publish(n=>b.post('live',now(),n));
  const first=await routes.snapshot(b.origin);
  const warm=await routes.page(0);
  assert.equal(warm.posts.length,2);
  assert.ok(warm.posts.every(item=>item.proof.sig===first.sig));
  advance(10);
  await store.sweep(now());
  assert.equal(await store.get(old.id),null);
  const partial=await routes.page(0);
  assert.equal(partial.posts.length,1);
  assert.equal(partial.posts[0].proof.count,1);
  assert.notEqual(partial.posts[0].proof.sig,first.sig);
  assert.equal((await verify(partial.posts[0])).id,live.id);
  const next=await store.publish(n=>b.post('next',now(),n));
  assert.equal((await routes.page(0)).posts.length,2);
  await store.remove(live.id,(n,event)=>b.remove(event,n),now());
  const final=await routes.page(0);
  assert.equal(final.posts.length,1);
  assert.equal((await verify(final.posts[0])).id,next.id);
  assert.equal(final.posts[0].proof.count,2);
});

test('expired directory prevents cached proofs from being served',async t=>{
  const {a,now,merge,routes,advance,doc}=await fixture(t);
  await merge([a.post('visible',now(),1)],1);
  assert.equal((await routes.page(0)).posts.length,1);
  doc.expires=now()+1;
  advance(1);
  assert.equal((await routes.page(0)).posts.length,0);
  assert.equal(await routes.snapshot(a.origin,true),null);
});
