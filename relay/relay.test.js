import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { openStore } from './storage.js';
import { identity, generateKey, verifyEvent, normalizeText, peerBaseUrl, pull, TTL } from './protocol.js';

const key = () => identity(generateKey());
const adminKey = randomBytes(32).toString('hex');
const clock = 1800000000000;
const changes = '/relay/v1/changes';
const vector = JSON.parse(readFileSync(new URL('./vector.json',import.meta.url)));
const connection = process.env.TEST_DATABASE_URL;

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

async function request(url, path, status = 200, body, admin = false) {
  const response = await fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type':'application/json', ...(admin ? {'X-Admin-Key':adminKey} : {}) },
    body: JSON.stringify(body)
  });
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return json;
}

test('wire examples, tampering, expiry and strict input', () => {
  const {postPage,removalPage,now} = vector;
  const [post] = postPage.events;
  const [removal] = removalPage.events;
  for (const e of [post, removal]) {
    assert.equal(verifyEvent(e, postPage.origin, now), e);
    assert.throws(() => verifyEvent(e, postPage.origin, e.created+TTL));
    assert.throws(() => verifyEvent(e, postPage.origin, e.created-1));
    assert.throws(() => verifyEvent(e, key().origin, now));
    for (const edit of [{id:'a'.repeat(64)}, {extra:0}, {text:'tampered'}, {seq:99}, {created:now}, {v:2}]) {
      assert.throws(() => verifyEvent({...e,...edit}, postPage.origin, now));
    }
  }
  for (const text of [' ', 'x'.repeat(501), '\ud800', 'ftp\0', 'https://example.org', 'www.example.org']) {
    assert.throws(() => normalizeText(text));
  }
  assert.equal(normalizeText('  hello '),'hello');
  assert.equal(normalizeText('🌎'.repeat(250)).length,500);
  for (const url of ['http://example.org', 'https://a:pass@host', 'https://peer/path','http://127.1']) {
    assert.throws(() => peerBaseUrl(url));
  }
});

test('bad pages cannot partially advance or poison a cursor', async t => {
  const store = await openStore({sqlite:':memory:',origin:key().origin});
  t.after(() => store.close());
  const a = key();
  const p = a.post('hello',clock,1);
  const q = a.post('world',clock,2);
  let page;
  const url = await listen(t, (req,res) => {
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(page));
  });
  for (const events of [[p,{...q,text:'bad'}],[q,p],[p,a.remove(p,3)],[p,{...q,extra:true}],[p,a.post('future',clock+1,3)]]) {
    page = {v:1,origin:a.origin,events};
    await assert.rejects(pull({url,origin:a.origin},store,()=>clock));
    assert.equal(await store.cursor(a.origin),0);
    assert.equal(await store.get(p.id),null);
  }
  page = {v:1,origin:a.origin,events:[p,q]};
  assert.equal(await pull({url,origin:a.origin},store,()=>clock),2);
  assert.equal(await store.apply(a.origin,0,[p,q],clock),false);
  assert.equal(await store.cursor(a.origin),2);
  await assert.rejects(pull({url,origin:a.origin},store,()=>clock));
});

async function pgTestDatabase(t) {
  // TEST_DATABASE_URL must point to a disposable test database with schema privileges.
  const { Client } = await import('pg');
  const client = new Client({connectionString:connection});
  await client.connect();
  const schema = 'rb_test_' + randomBytes(12).toString('hex');
  try { await client.query('CREATE SCHEMA ' + schema); }
  catch (e) { await client.end(); throw e; }
  const url = new URL(connection);
  url.searchParams.set('options','-c search_path='+schema);
  return {postgres:url.href, async dispose(){
    try { await client.query('DROP SCHEMA '+schema+' CASCADE'); }
    finally { await client.end(); }
  }};
}

for (const pg of [false,true]) {
  test(pg ? 'PostgreSQL ↔ SQLite over HTTP' : 'SQLite ↔ SQLite over HTTP',
    {skip: pg && !connection ? 'Set TEST_DATABASE_URL for PostgreSQL' : false}, async t => {
    const dir = mkdtempSync(join(tmpdir(),'rb-test-'));
    const db = pg ? await pgTestDatabase(t) : {sqlite:join(dir,'a.sqlite')};
    const a = key(), b = key();
    const configA = {...db, origin:a.origin, peers:[b.origin]};
    const configB = {sqlite:join(dir,'b.sqlite'), origin:b.origin, peers:[a.origin]};
    let sa, sb;
    t.after(async () => {
      await sa?.close();
      await sb?.close();
      await db.dispose?.();
      rmSync(dir,{recursive:true,force:true});
    });
    let time = clock;
    const now = () => time;
    sa = await openStore(configA);
    sb = await openStore(configB);
    const app = (signer,store) => createApp({ signer,store,adminKey,now,cooldownMs:0,reportThreshold:1 });
    const A = await listen(t, app(a,sa));
    const B = await listen(t, app(b,sb));
    const fromA = () => pull({url:A,origin:a.origin},sb,now);
    const fromB = () => pull({url:B,origin:b.origin},sa,now);
    const post = (url,text) => request(url,'/posts',201,{text});
    assert.deepEqual(await request(A,'/relay/v1/info'),{v:1,origin:a.origin});
    for (const query of ['?after=-1','?after=01','?limit=101','?after=0&after=0','?after=9007199254740992']) {
      await request(A,changes+query,400);
    }
    await request(A,'/posts',400,{text:'www.example.org'});
    const [x,y] = await Promise.all([post(A,'नमस्कार'),post(B,'Hello')]);
    assert.equal(await fromA(),1);
    assert.equal(await fromB(),1);
    assert.deepEqual(await request(A,'/posts'),await request(B,'/posts'));
    assert.equal(await fromA(),0);
    assert.equal((await request(B,changes)).events.length,1);
    const remove = id => '/admin/posts/'+id+'/purge';
    await request(B,remove(x.id),401,{});
    assert.equal((await request(B,remove(x.id),200,{},true)).scope,'local');
    assert.equal((await request(A,'/posts')).length,2);
    assert.equal((await request(B,'/posts')).length,1);
    await request(A,'/posts/'+x.id+'/report',200,{});
    assert.equal((await request(A,'/admin/posts',200,undefined,true))[0].count,1);
    assert.equal((await request(A,remove(x.id),200,{},true)).scope,'origin');
    assert.equal(await fromA(),1);
    assert.equal((await sb.get(x.id)).kind,'remove');
    assert.equal((await sb.get(x.id)).text,'');
    await request(B,remove(y.id),200,{},true);
    assert.equal((await request(A,'/posts')).length,1); // B has not yet been polled.
    assert.equal(await fromB(),1);
    assert.deepEqual(await request(A,'/posts'),[]);
    const late = await post(A,'removed before first sync');
    await request(A,remove(late.id),200,{},true);
    assert.equal(await fromA(),1);
    assert.equal((await sb.get(late.id)).kind,'remove');
    await Promise.all(Array.from({length:101},(_,i)=>sa.publish(n=>a.post('p'+i,time,n))));
    assert.equal(await fromA(),101);
    assert.equal((await request(B,'/posts?limit=100&offset=100')).length,1);
    assert.equal(await sb.cursor(a.origin),105);
    const sample = (await sa.feed(time))[0];
    assert.equal(await sa.claim('test-token',time+60000),true);
    await sa.flag(sample.id,time);
    await sa.flag(sample.id,time);
    await sa.close(); await sb.close();
    await assert.rejects(openStore({...configA,origin:b.origin}), /mismatch/);
    sa = await openStore(configA);
    sb = await openStore(configB);
    assert.equal(await sb.cursor(a.origin),105);
    assert.equal(await sa.claim('test-token',time+60000),false);
    assert.deepEqual((await sa.flagged(time)).map(e=>e.id),[sample.id]);
    const next = await sa.publish(n=>a.post('after restart',time,n));
    assert.equal(next.seq,106);
    const restarted = await listen(t,app(a,sa));
    time += TTL-1;
    assert.equal(await pull({url:restarted,origin:a.origin},sb,now),1);
    assert.equal((await sb.feed(time)).length,100);
    time++;
    for (const store of [sa,sb]) {
      assert.deepEqual(await store.feed(time),[]);
      await store.sweep(time);
      assert.equal(await store.get(x.id),null);
      assert.equal(await store.get(next.id),null);
    }
    assert.equal(await sb.cursor(a.origin),106);
    assert.deepEqual(await sa.flagged(time),[]);
    assert.equal(await sa.claim('test-token',time+60000),true);
  });
}

test('revoking a peer removes their posts from the local feed on restart', async () => {
  const folder = mkdtempSync(join(tmpdir(),'rb-revoke-'));
  const config = {sqlite:join(folder,'relay.sqlite'),origin:key().origin};
  const peer = key();
  let db;
  try {
    db = await openStore({...config, peers:[peer.origin]});
    await db.apply(peer.origin,0,[peer.post('foreign',clock,1)],clock);
    assert.equal((await db.feed(clock)).length,1);
    await db.close();
    db = await openStore({...config,peers:[]});
    assert.deepEqual(await db.feed(clock),[]);
  } finally {
    await db?.close();
    rmSync(folder,{recursive:true,force:true});
  }
});

test('the storage contract rejects misconfiguration and rolls back a partial batch', async t => {
  const a = key(), b = key();
  await assert.rejects(openStore({origin:a.origin}),/exactly one/);
  await assert.rejects(openStore({origin:a.origin,sqlite:':memory:',postgres:'unused'}),/exactly one/);
  const store = await openStore({origin:a.origin,sqlite:':memory:'});
  t.after(()=>store.close());
  const x = b.post('one', clock, 1);
  const y = b.post('two', clock, 2);
  await assert.rejects(store.apply(b.origin,0,[y,x],clock), /Unsorted/);
  assert.equal(await store.get(y.id),null);
  assert.equal(await store.cursor(b.origin),0);
  await assert.rejects(store.publish(()=>{throw Error('test rollback');}),/test rollback/);
  assert.equal((await store.publish(n=>a.post('ok',clock,n))).seq,1);
});

test('peers reject redirects, oversized pages and unexpected media types', async t => {
  const store = await openStore({sqlite:':memory:',origin:key().origin});
  t.after(() => store.close());
  const origin = key().origin;
  let mode;
  const url = await listen(t, (req,res) => {
    if (mode==='redirect') res.writeHead(302,{Location:'/unexpected'});
    else res.setHeader('Content-Type',mode==='text'?'text/plain':'application/json');
    res.end(mode==='big' ? 'x'.repeat(1048577) : JSON.stringify({v:1,origin,events:[]}));
  });
  for (mode of ['redirect','big','text']) await assert.rejects(pull({origin,url},store));
  assert.equal(await store.cursor(origin),0);
});
