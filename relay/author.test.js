import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore} from './storage.js';
import {identity,generateKey,TTL,verifyEvent} from './protocol.js';
import {createApp} from './app.js';
import {createEntry} from './entry.js';
import {gatewayRoute,newGatewayKey,openGateway} from './gateway.js';
import {exchange} from './client.js';

const secretKey = () => randomBytes(32).toString('hex');
const hash = secret => createHash('sha256').update(secret,'ascii').digest('hex');
const start = 1800000000000;

async function listen(t,handler) {
  const server = createServer(handler).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return 'http://127.0.0.1:'+server.address().port;
}

async function board(t) {
  const signer=identity(generateKey());
  const store=await openStore({origin:signer.origin,sqlite:':memory:'});
  t.after(()=>store.close());
  const gateway=await openGateway(await newGatewayKey());
  const config=Buffer.from(await gateway.publicKeyConfig).toString('base64');
  const token=secretKey();
  const adminKey=secretKey();
  let time=start;
  const now=()=>time;
  const privateGateway=gatewayRoute({gateway,token,store,signer,now});
  const publisher=await listen(t,createApp({store,signer,adminKey,now,privateGateway}));
  const entry=createEntry({gateway:publisher+'/gateway',token,assets:new Map(),
    size:4224,cooldownMs:0,batchMs:0});
  const bodies=[],sizes=[];
  const edge=await listen(t,(req,res)=>{
    const chunks=[];
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>bodies.push(Buffer.concat(chunks)));
    res.on('finish',()=>sizes.push(res.getHeader('content-length')));
    entry(req,res);
  });
  const url=edge+'/ohttp';
  const call=action=>exchange(action,config,url,now());
  const replay=async body=>{
    const response=await fetch(url,{
      method:'POST',headers:{'Content-Type':'message/ohttp-req'},body
    });
    assert.equal(response.status,200);
    return Buffer.from(await response.arrayBuffer());
  };
  return {store,signer,call,replay,bodies,sizes,publisher,adminKey,now,
    advance:ms=>{time+=ms;}};
}

function assertPrivate(value,secret,deleteHash) {
  const json=JSON.stringify(value);
  assert.ok(!json.includes(secret));
  assert.ok(!json.includes(deleteHash));
  assert.ok(!json.includes('"deleteHash"'));
  assert.ok(!json.includes('"delete_hash"'));
  assert.ok(!json.includes('"secret"'));
}

test('OHTTP author deletion preserves legacy posts and rejects wrong secrets and replay',async t=>{
  const {store,signer,call,replay,bodies,sizes,now}=await board(t);
  const secret=secretKey();
  const deleteHash=hash(secret);
  assert.deepEqual(await call({action:'post',text:'Legacy post'}),{ok:true});
  const [legacy]=await store.feed(now());
  await assert.rejects(call({action:'delete',id:legacy.id,secret}),/Request rejected/);

  const result=await call({action:'post',text:'Anonymous post',deleteHash});
  const postBody=bodies.at(-1);
  assert.match(result.id,/^[a-f0-9]{64}$/);
  assert.deepEqual(result,{ok:true,id:result.id});
  const {id}=result;
  const post=await store.get(id);
  assert.equal(post.kind,'post');
  verifyEvent(post,signer.origin,now());
  await replay(postBody);
  assert.equal((await store.feed(now())).length,2);

  const page=await call({action:'read',offset:0});
  assert.deepEqual(page.posts.find(p=>p.id===id),{
    id,text:'Anonymous post',created_at:new Date(start).toISOString()
  });
  await call({action:'report',id});
  assertPrivate([page,post,await store.feed(now()),await store.flagged(now()),
    await store.changes(0,100,now())],secret,deleteHash);

  for (const bad of [secretKey(),deleteHash,'A'.repeat(64),'a'.repeat(63),
    'a'.repeat(65),'g'.repeat(64),null,123,[secret]]) {
    await assert.rejects(call({action:'delete',id,secret:bad}),/Request rejected/);
  }
  await assert.rejects(call({action:'delete',id:secretKey(),secret}),/Request rejected/);
  await assert.rejects(call({action:'delete',id,secret,extra:true}),/Request rejected/);
  await assert.rejects(call({action:'delete',id}),/Request rejected/);
  assert.deepEqual(await store.get(id),post);

  assert.deepEqual(await call({action:'delete',id,secret}),{ok:true});
  const deleteBody=bodies.at(-1);
  const removed=await store.get(id);
  assert.equal(removed.kind,'remove');
  assert.equal(removed.seq,post.seq+1);
  assert.equal(removed.created,post.created);
  assert.equal(removed.nonce,post.nonce);
  assert.equal(removed.text,'');
  verifyEvent(removed,signer.origin,now());
  assertPrivate([removed,await store.changes(0,100,now())],secret,deleteHash);

  await assert.rejects(call({action:'delete',id,secret}),/Request rejected/);
  const replayResponse=await replay(deleteBody);
  assert.ok(replayResponse.length>32000);
  assert.deepEqual(await store.get(id),removed);
  assert.deepEqual(await store.flagged(now()),[]);
  assert.deepEqual((await call({action:'read',offset:0})).posts.map(p=>p.id),[legacy.id]);
  assert.ok(bodies.every(body=>body.length===4224 &&
    !body.includes(secret) && !body.includes(deleteHash) && !body.includes('Anonymous post')));
  assert.ok(Number(sizes[0])>32000 && sizes.every(size=>size===sizes[0]));
});

test('OHTTP rejects malformed deletion hashes and unexpected post fields',async t=>{
  const {call,store,now}=await board(t);
  const text='Validation test';
  for (const deleteHash of [null,false,1,'','A'.repeat(64),'0'.repeat(63),
    '0'.repeat(65),'z'.repeat(64),[secretKey()],{}]) {
    await assert.rejects(call({action:'post',text,deleteHash}),/Request rejected/);
  }
  await assert.rejects(call({action:'post',text,secret:secretKey()}),/Request rejected/);
  await assert.rejects(call({action:'post',text,deleteHash:secretKey(),extra:true}),/Request rejected/);
  assert.deepEqual(await store.feed(now()),[]);
  assert.deepEqual(await store.changes(0,100,now()),[]);
});

test('only the original publisher accepts author deletion and peers receive ordinary signed removals',async t=>{
  const source=await board(t);
  const peer=await board(t);
  const secret=secretKey();
  const deleteHash=hash(secret);
  const {id}=await source.call({action:'post',text:'Peer visibility',deleteHash});
  const origin=source.signer.origin;
  const posts=await source.store.changes(0,100,start);
  assert.equal(posts.length,1);
  assertPrivate(posts,secret,deleteHash);
  assert.equal(await peer.store.apply(origin,0,posts,start),true);
  assert.deepEqual(await peer.store.get(id),posts[0]);
  await assert.rejects(peer.call({action:'delete',id,secret}),/Request rejected/);
  assert.equal((await peer.store.get(id)).kind,'post');
  assert.deepEqual(await source.call({action:'delete',id,secret}),{ok:true});

  const after=await peer.store.cursor(origin);
  const removals=await source.store.changes(after,100,start);
  assert.equal(removals.length,1);
  assert.equal(removals[0].kind,'remove');
  assertPrivate(removals,secret,deleteHash);
  assert.equal(await peer.store.apply(origin,after,removals,start),true);
  assert.deepEqual(await peer.store.feed(start),[]);
  assert.deepEqual(await peer.store.get(id),removals[0]);
});

test('moderator purge remains available and expired posts cannot be author-deleted',async t=>{
  const {store,call,publisher,adminKey,now,advance}=await board(t);
  const secret=secretKey();
  const deleteHash=hash(secret);
  const {id}=await call({action:'post',text:'Moderated post',deleteHash});
  const response=await fetch(publisher+'/admin/posts/'+id+'/purge',{
    method:'POST',headers:{'X-Admin-Key':adminKey}
  });
  assert.equal(response.status,200);
  await response.arrayBuffer();
  assert.equal((await store.get(id)).kind,'remove');
  await assert.rejects(call({action:'delete',id,secret}),/Request rejected/);

  const expiring=await call({action:'post',text:'Expiring post',deleteHash});
  advance(TTL);
  await assert.rejects(call({action:'delete',id:expiring.id,secret}),/Request rejected/);
  await store.sweep(now());
  assert.equal(await store.get(expiring.id),null);
  assert.deepEqual(await store.feed(now()),[]);
});

test('SQLite credentials persist privately and are cleaned atomically on removal and expiry',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'blurit-author-'));
  const sqlite=join(dir,'board.sqlite');
  const signer=identity(generateKey());
  const options={sqlite,origin:signer.origin};
  let store,db;
  t.after(async()=>{
    db?.close();
    await store?.close();
    await rm(dir,{recursive:true,force:true});
  });
  store=await openStore(options);
  const secret=secretKey();
  const deleteHash=hash(secret);
  const publish=(text,credential)=>store.publish(seq=>signer.post(text,start,seq),credential);
  const remove=(seq,old)=>signer.remove(old,seq);
  const author=await publish('Author removal',deleteHash);
  const moderator=await publish('Moderator removal',hash(secretKey()));
  const expiring=await publish('Expiry',hash(secretKey()));
  const legacy=await publish('Legacy');
  await store.close();
  store=await openStore(options);
  db=new DatabaseSync(sqlite);
  const credentials=()=>db.prepare('SELECT * FROM rb1_deletions ORDER BY id').all();
  const credential=id=>db.prepare('SELECT * FROM rb1_deletions WHERE id=?').get(id);
  assert.equal(credentials().length,3);
  assert.deepEqual({...credential(author.id)},{id:author.id,delete_hash:deleteHash});
  assert.equal(credential(legacy.id),undefined);
  assertPrivate(db.prepare('SELECT * FROM rb1_events').all(),secret,deleteHash);
  assert.ok(!JSON.stringify(credentials()).includes(secret));

  for (const bad of [null,'',false,'A'.repeat(64),secretKey()]) {
    assert.equal(await store.remove(author.id,remove,start,bad),null);
  }
  assert.equal(await store.remove(legacy.id,remove,start,deleteHash),null);
  await assert.rejects(store.remove(author.id,()=>{throw Error('Signing failed');},start,deleteHash),
    /Signing failed/);
  assert.deepEqual(await store.get(author.id),author);
  assert.equal(credential(author.id).delete_hash,deleteHash);

  const results=await Promise.all([
    store.remove(author.id,remove,start,deleteHash),
    store.remove(author.id,remove,start,deleteHash)
  ]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal(results.find(Boolean).seq,legacy.seq+1);
  assert.equal(credential(author.id),undefined);
  assert.equal((await store.remove(moderator.id,remove,start)).kind,'remove');
  assert.equal(credential(moderator.id),undefined);
  assert.equal((await store.remove(legacy.id,remove,start)).kind,'remove');
  assert.equal(credentials().length,1);
  assert.equal(await store.remove(expiring.id,remove,start+TTL,credential(expiring.id).delete_hash),null);
  await store.sweep(start+TTL);
  assert.deepEqual(credentials(),[]);
  assert.equal(await store.get(expiring.id),null);
});

test('SQLite credential insertion failure rolls back the post and revision',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'blurit-atomic-'));
  const sqlite=join(dir,'board.sqlite');
  const signer=identity(generateKey());
  let store,db;
  t.after(async()=>{
    db?.close();
    await store?.close();
    await rm(dir,{recursive:true,force:true});
  });
  store=await openStore({sqlite,origin:signer.origin});
  db=new DatabaseSync(sqlite);
  db.exec(`CREATE TRIGGER reject_credential BEFORE INSERT ON rb1_deletions
    BEGIN SELECT RAISE(ABORT,'Credential insertion failed'); END`);
  const build=seq=>signer.post('Atomic publication',start,seq);
  await assert.rejects(store.publish(build,hash(secretKey())),/Credential insertion failed/);
  assert.deepEqual(await store.feed(start),[]);
  assert.deepEqual(await store.changes(0,100,start),[]);
  assert.equal(db.prepare('SELECT rev FROM rb1_meta WHERE slot=1').get().rev,0);
  db.exec('DROP TRIGGER reject_credential');
  await assert.rejects(store.publish(build,null));
  await assert.rejects(store.publish(build,'A'.repeat(64)));
  const post=await store.publish(build,hash(secretKey()));
  assert.equal(post.seq,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rb1_deletions').get().n,1);
});
