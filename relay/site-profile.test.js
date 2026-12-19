import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initSite,changeIdentity,renewIfDue} from './enrollment.js'
import {issueInvitation} from './invitation.js'
import {readBook,updateBook,refreshBook} from './book-io.js'
import {observe,decide} from './peer-book.js'
import {siteProfile} from './site-profile.js'
import {verifyProfile} from './portable.js'
import {createNetworkClient} from './network-client.js'
import {selectedPosts} from './profile-policy.js'

async function pair(t) {
  const root=await mkdtemp(join(tmpdir(),'blurit-profile-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const dir=join(root,'a')
  const a=await initSite(dir,'test-abc','http://127.0.0.1:8161','http://127.0.0.1:8162',true)
  const b=await initSite(join(root,'b'),'test-abc','http://127.0.0.1:8171','http://127.0.0.1:8172')
  const key=b.self.card.origin
  const book=await updateBook(dir,async current=>decide(await observe(current,b.self),key,'follow'))
  return {a,b,book,key,dir}
}

test('non-advertised peer verifies posts without disclosing its invitation, key or routes',async t=>{
  const {a,b,book,key}=await pair(t)
  const profile=await verifyProfile(await siteProfile(book))
  for(const value of [key,b.self.sig,b.self.card.url,b.self.card.entry,b.self.card.config])
    assert.ok(!JSON.stringify(profile).includes(value))
  assert.deepEqual(profile.seeds,[a.self.card.entry])
  const approved=new Set(profile.trust.origins)
  const one={event:{origin:key}},two={event:{origin:'a'.repeat(43)}}
  assert.deepEqual(await selectedPosts([one,two],approved,profile.policy),[one])
  assert.ok(approved.has(key))
  const client=await createNetworkClient({...profile,send:async()=>({version:1,posts:[one],more:false})})
  await assert.rejects(client({action:'read',offset:0}),/Invalid proof/)
})

test('expired profile refuses new reads, writes and user imports',async t=>{
  const {book}=await pair(t)
  const profile=await siteProfile(book)
  let time=Date.now(),sent=0
  const client=await createNetworkClient({...profile,clock:()=>time,send:async()=>{sent++}})
  time=profile.policy.expires
  await assert.rejects(client({action:'read',offset:0}))
  await assert.rejects(client({action:'post',text:'expired'}))
  assert.equal(sent,0)
  profile.policy.expires=Date.now()-1
  await assert.rejects(verifyProfile(profile))
})

test('an operator block wins over an in-flight discovery poll',async t=>{
  const {key,dir}=await pair(t)
  await assert.rejects(refreshBook(dir,async snapshot=>{
    await updateBook(dir,book=>decide(book,key,'block'))
    snapshot.peers[0].checked=Date.now()
    return snapshot
  }),/Concurrent changes/)
  assert.equal((await readBook(dir)).peers[0].mode,'block')
})

test('online renewal preserves sharing and revision and never reverses revocation',async t=>{
  const {dir,a}=await pair(t)
  const pem=await readFile(join(dir,'relay.pem'),'utf8')
  const self=await issueInvitation({card:a.self.card,pem,share:true,revision:2,lifetime:3600000})
  await updateBook(dir,book=>({...book,self}))
  const renewed=await renewIfDue(dir)
  assert.equal(renewed.self.revision,3)
  assert.equal(renewed.self.share,true)
  assert.ok(renewed.self.expires>self.expires)
  assert.deepEqual(await renewIfDue(dir),renewed)
  const revoked=await changeIdentity(dir,'revoke')
  assert.deepEqual(await renewIfDue(dir),revoked)
  await assert.rejects(siteProfile(revoked))
})
