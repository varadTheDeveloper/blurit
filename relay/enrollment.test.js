import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initSite,changeIdentity} from './enrollment.js';
import {readBook,saveJSON,updateBook} from './book-io.js';
import {verifyInvitation} from './invitation.js';
import {observe,decide,followed,introductions} from './peer-book.js';
import {generateKey,identity} from './protocol.js';
import {openGateway} from './gateway.js';
import {openFromCards} from './open-network.js';

const network='blurit-test';
const local=port=>`http://127.0.0.1:${port}`;
const json=async (dir,name)=>JSON.parse(await readFile(join(dir,name),'utf8'));

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'blurit-enrollment-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return join(root,'site');
}

async function snapshot(dir) {
  const names=(await readdir(dir)).sort();
  return Promise.all(names.map(async name=>[name,await readFile(join(dir,name))]));
}

test('initialization creates a private, independently verifiable site',async t=>{
  const dir=await fixture(t);
  const book=await initSite(dir,network,local(8101),local(8102));
  assert.deepEqual(await readBook(dir),book);
  assert.equal(book.v,1);
  assert.equal(book.network,network);
  assert.equal(book.local,true);
  assert.deepEqual(book.peers,[]);
  assert.equal(book.self.revision,1);
  assert.equal(book.self.status,'active');
  assert.equal(book.self.share,false);
  assert.equal(book.self.previous,null);
  assert.equal(book.self.rotation,null);
  assert.deepEqual(introductions(book),[]);
  assert.deepEqual(await json(dir,'invitation.json'),book.self);
  assert.deepEqual(await verifyInvitation(book.self,{network,local:true}),book.self);
  await assert.rejects(verifyInvitation(book.self,{network}));
  await openFromCards([book.self.card]);

  const pem=await readFile(join(dir,'relay.pem'),'utf8');
  assert.equal(identity(pem).origin,book.self.card.origin);
  const gateway=await json(dir,'gateway.private.json');
  await openGateway(gateway);
  const config=Buffer.from(book.self.card.config,'base64');
  assert.equal(config.length,76);
  assert.equal(config.subarray(0,5).toString('hex'),'004a010010');
  assert.equal(config.subarray(5,70).toString('base64'),gateway.pub);
  assert.equal(config.subarray(70).toString('hex'),'000400010001');

  const secrets=await json(dir,'secrets.private.json');
  assert.deepEqual(Object.keys(secrets).sort(),['admin','token']);
  assert.match(secrets.admin,/^[0-9a-f]{64}$/);
  assert.match(secrets.token,/^[0-9a-f]{64}$/);
  assert.notEqual(secrets.admin,secrets.token);
  assert.equal((await stat(join(dir,'board.sqlite'))).size,0);
  if (process.platform!=='win32') {
    assert.equal((await stat(dir)).mode&0o077,0);
    for (const name of await readdir(dir)) {
      assert.equal((await stat(join(dir,name))).mode&0o077,0);
    }
  }

  const before=await snapshot(dir);
  await assert.rejects(initSite(dir,network,local(8103),local(8104)),{code:'EEXIST'});
  assert.deepEqual(await snapshot(dir),before);
});

test('public enrollment and renewal require explicit sharing',async t=>{
  const dir=await fixture(t);
  const first=await initSite(
    dir,network,'https://board.example.org','https://entry.example.org',true
  );
  assert.equal(first.local,false);
  assert.deepEqual(introductions(first),[first.self]);
  await verifyInvitation(first.self,{network});

  const renewed=await changeIdentity(dir,'renew');
  assert.equal(renewed.self.revision,2);
  assert.equal(renewed.self.share,false);
  assert.deepEqual(renewed.self.card,first.self.card);
  assert.ok(renewed.self.expires>=first.self.expires);
  assert.deepEqual(introductions(renewed),[]);
  assert.deepEqual(await readBook(dir),renewed);
  assert.deepEqual(await json(dir,'invitation.json'),renewed.self);

  const shared=await changeIdentity(dir,'renew',true);
  assert.equal(shared.self.revision,3);
  assert.deepEqual(introductions(shared),[shared.self]);
  await verifyInvitation(shared.self,{network});
});

test('revocation persists a signed permanent tombstone',async t=>{
  const dir=await fixture(t);
  const first=await initSite(dir,network,local(8201),local(8202),true);
  const revoked=await changeIdentity(dir,'revoke',true);
  assert.equal(revoked.self.status,'revoked');
  assert.equal(revoked.self.share,false);
  assert.equal(revoked.self.revision,2);
  assert.deepEqual(revoked.self.card,first.self.card);
  await verifyInvitation(revoked.self,{network,local:true});
  assert.deepEqual(await json(dir,'invitation.json'),revoked.self);
  assert.deepEqual(introductions(revoked),[]);
  for (const action of ['renew','rotate','revoke']) {
    await assert.rejects(changeIdentity(dir,action),/revoked/i);
  }
  assert.deepEqual(await readBook(dir),revoked);
  await assert.rejects(stat(dir+'-rotated'),{code:'ENOENT'});
});

test('rotation preserves operator decisions and isolates all identity state',async t=>{
  const dir=await fixture(t);
  const first=await initSite(dir,network,local(8301),local(8302),true);
  const peer=await initSite(dir+'-peer',network,local(8303),local(8304));
  const other=await initSite(dir+'-other',network,local(8305),local(8306),true);
  const original=await updateBook(dir,async book=>{
    book=await observe(book,peer.self);
    book=await observe(book,other.self);
    assert.deepEqual(followed(book),[]);
    book=decide(book,peer.self.card.origin,'follow');
    return decide(book,other.self.card.origin,'block');
  });
  await writeFile(join(dir,'board.sqlite'),'old database fixture');
  await writeFile(join(dir,'runtime.json'),'{"running":true}');
  const before=await snapshot(dir);
  const rotated=await changeIdentity(dir,'rotate');
  const destination=dir+'-rotated';
  assert.deepEqual(await snapshot(dir),before);
  assert.deepEqual(await readBook(destination),rotated);
  assert.deepEqual(await json(destination,'invitation.json'),rotated.self);
  assert.deepEqual(rotated.peers,original.peers);
  assert.deepEqual(followed(rotated),[peer.self]);
  assert.equal(rotated.self.share,false);
  assert.equal(rotated.self.revision,first.self.revision+1);
  assert.equal(rotated.self.previous,first.self.card.origin);
  assert.match(rotated.self.rotation,/^[A-Za-z0-9_-]{86}$/);
  assert.notEqual(rotated.self.card.origin,first.self.card.origin);
  assert.notEqual(rotated.self.card.config,first.self.card.config);
  assert.equal(rotated.self.card.url,first.self.card.url);
  assert.equal(rotated.self.card.entry,first.self.card.entry);
  await verifyInvitation(rotated.self,{network,local:true});
  await assert.rejects(verifyInvitation(
    {...rotated.self,rotation:first.self.sig},{network,local:true}
  ));
  const pem=await readFile(join(destination,'relay.pem'),'utf8');
  assert.equal(identity(pem).origin,rotated.self.card.origin);
  const oldSecrets=await json(dir,'secrets.private.json');
  const freshSecrets=await json(destination,'secrets.private.json');
  assert.notEqual(oldSecrets.token,freshSecrets.token);
  assert.notEqual(oldSecrets.admin,freshSecrets.admin);
  assert.notEqual(
    (await json(dir,'gateway.private.json')).secret,
    (await json(destination,'gateway.private.json')).secret
  );
  assert.equal((await stat(join(destination,'board.sqlite'))).size,0);
  await assert.rejects(stat(join(destination,'runtime.json')),{code:'ENOENT'});

  const fresh=await snapshot(destination);
  await assert.rejects(changeIdentity(dir,'rotate'),{code:'EEXIST'});
  assert.deepEqual(await snapshot(destination),fresh);
  assert.deepEqual(await snapshot(dir),before);
});

test('identity changes fail closed on key mismatch or invalid action',async t=>{
  const dir=await fixture(t);
  await initSite(dir,network,local(8401),local(8402));
  await writeFile(join(dir,'relay.pem'),generateKey());
  const before=await snapshot(dir);
  for (const action of ['renew','revoke','rotate','unknown']) {
    await assert.rejects(changeIdentity(dir,action));
  }
  assert.deepEqual(await snapshot(dir),before);
  await assert.rejects(stat(dir+'-rotated'),{code:'ENOENT'});
});

test('book updates exclude concurrent writers and release locks on failure',async t=>{
  const dir=await fixture(t);
  const initial=await initSite(dir,network,local(8501),local(8502));
  await updateBook(dir,async book=>{
    await assert.rejects(updateBook(dir,value=>value),{code:'EEXIST'});
    assert.deepEqual(await readBook(dir),initial);
    return book;
  });
  await assert.rejects(updateBook(dir,async ()=>{
    throw new Error('transform failed');
  }),/transform failed/);
  await assert.rejects(updateBook(dir,book=>({
    ...book,self:{...book.self,revision:2}
  })));
  assert.deepEqual(await readBook(dir),initial);
  assert.deepEqual(await updateBook(dir,book=>book),initial);
  await assert.rejects(stat(join(dir,'peers.lock')),{code:'ENOENT'});
});

test('invalid persisted signatures are rejected and failed JSON saves preserve data',async t=>{
  const dir=await fixture(t);
  const book=await initSite(dir,network,local(8601),local(8602));
  const path=join(dir,'peers.json');
  const before=await readFile(path);
  await assert.rejects(saveJSON(path,{bad:1n}));
  assert.deepEqual(await readFile(path),before);
  await saveJSON(path,{...book,self:{...book.self,share:true}});
  await assert.rejects(readBook(dir));
  await assert.rejects(updateBook(dir,()=>book));
  await assert.rejects(stat(join(dir,'peers.lock')),{code:'ENOENT'});
  assert.equal((await readdir(dir)).some(name=>name.endsWith('.tmp')),false);
});
