import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { verifyDirectory, discover, directoryPayload } from './directory.js'
import { createNetworkClient } from './network-client.js'

const now = 1800000000000
const day = 86400000
const network = 'blurit-test'
const keypair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { key: publicKey.export({ format: 'jwk' }).x, privateKey }
}
const voters = Array.from({ length: 3 }, keypair)
const trust = { network, keys: voters.map(v => v.key), minimum: 1 }
const nodes = Array.from({ length: 3 }, (_, i) => ({
  origin: keypair().key,
  url: `http://127.0.0.1:${8100 + i}`,
  entry: `http://127.0.0.1:${8200 + i}`,
  config: randomBytes(76).toString('base64')
}))
const seeds = nodes.map(n => n.url)
function signed(overrides = {}, signers = voters.slice(0, 2)) {
  const doc = { v: 2, network, version: 1, issued: now - 1000,
    expires: now + day, nodes: structuredClone(nodes), ...overrides, signatures: [] }
  doc.signatures = signers.map(({ key, privateKey }) => ({
    key, sig: sign(null, directoryPayload(doc), privateKey).toString('base64url')
  }))
  return doc
}
const verify = (doc, pins = trust) => verifyDirectory(doc, pins, now)
const offline = async () => { throw new Error('offline') }
const lookup = (current, fetcher = offline, pins = trust) =>
  discover({ trust: pins, current, seeds, now: () => now, fetcher })
const responses = (...docs) => async url => {
  const i = seeds.indexOf(new URL(url).origin)
  if (!docs[i]) return offline()
  return Response.json(docs[i])
}

test('canonical signed payload and valid majority', async () => {
  const d = signed()
  assert.equal(new Set(nodes.map(n => n.config)).size, 3)
  const expected = ['reblurit/directory/2', network, d.version, d.issued, d.expires,
    nodes.map(n => [n.origin, n.url, n.entry, n.config])]
  assert.deepEqual(Buffer.from(directoryPayload(d)), Buffer.from(JSON.stringify(expected)))
  await verify(d)
})

test('rejects tampering, insufficient votes, duplicates and unpinned voters', async () => {
  const d = signed()
  d.nodes[0].config = randomBytes(76).toString('base64')
  await assert.rejects(verify(d))
  for (const signers of [[voters[0]], [voters[0], voters[0]], [voters[0], keypair()]])
    await assert.rejects(verify(signed({}, signers)))
  await assert.rejects(verify(signed({ network: 'another-network' })))
})

test('rejects expiry, excessive lifetime and rollback below pinned minimum', async () => {
  await assert.rejects(verify(signed({ expires: now })))
  await assert.rejects(verify(signed({ issued: now, expires: now + 7 * day + 1 })))
  await assert.rejects(verify(signed(), { ...trust, minimum: 2 }))
})

test('rejects signed malformed nodes, duplicate endpoints and mixed transports', async () => {
  for (const patch of [{ url: nodes[1].entry }, { entry: nodes[0].url },
    { entry: nodes[0].entry + '/' }, { url: 'https://example.test' },
    { config: 'AAAA' }, { origin: 'invalid' }, { extra: true }]) {
    const altered = structuredClone(nodes)
    Object.assign(altered[0], patch)
    await assert.rejects(verify(signed({ nodes: altered })))
  }
})

test('discovery selects highest valid version and prevents rollback', async () => {
  const a = signed(), b = signed({ version: 2 }), c = signed({ version: 3 })
  const bad = signed({ version: 4 }, [voters[0]])
  assert.deepEqual(await lookup(a, responses(b, c, bad)), c)
  assert.deepEqual(await lookup(c, responses(a, b)), c)
})

test('offline discovery requires a valid current directory', async () => {
  const d = signed()
  assert.deepEqual(await lookup(d), d)
  await assert.rejects(lookup(null))
  await assert.rejects(lookup(signed({ expires: now - 1 })))
  await assert.rejects(lookup(d, offline, { ...trust, minimum: 2 }))
})

test('discovery rejects conflicting signed directories at the same version', async () => {
  const a = signed({ version: 2 }), b = signed({ version: 2, expires: now + 2 * day })
  await assert.rejects(lookup(null, responses(a, b)))
  await assert.rejects(lookup(a, responses(b)))
})

const read = { action: 'read', offset: 0 }
const report = { action: 'report', id: 'test-post' }
const page = { posts: [], more: false, version: 1 }
const ack = { ok: true, version: 1 }
async function client(failures = [], onion = false) {
  const calls = []
  const send = async (action, config, url) => {
    calls.push({ action, config, url })
    if (failures.includes(calls.length)) throw new Error('unavailable')
    return action.action === 'read' ? page : ack
  }
  const request = await createNetworkClient({ directory: signed(), trust,
    preferred: nodes[0].entry, send, clock: () => now, onion, allowSwitch:()=>true })
  return { request, calls }
}

test('write requires read, failed write is never retried and clears readiness', async () => {
  const { request, calls } = await client([2])
  await assert.rejects(request(report))
  assert.equal(calls.length, 0)
  assert.deepEqual(await request(read), page)
  await assert.rejects(request(report))
  await assert.rejects(request(report))
  assert.equal(calls.length, 2)
  await request(read)
  assert.deepEqual(await request(report), ack)
  assert.deepEqual(calls.map(c => c.action.action), ['read', 'report', 'read', 'report'])
  for (const [i,{ action, config, url }] of calls.entries()) {
    assert.equal(action.network, network)
    assert.equal(action.version, 1)
    const route=nodes[i<2 ? 0 : 1]
    assert.equal(config, route.config)
    assert.equal(url, route.entry + '/ohttp')
  }
})

test('read fails over once and subsequent write uses the successful route', async () => {
  const { request, calls } = await client([1])
  assert.deepEqual(await request(read), page)
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0].url, calls[1].url)
  assert.ok(nodes.some(n => calls[1].url === n.entry + '/ohttp' && calls[1].config === n.config))
  await request(report)
  assert.equal(calls[2].url, calls[1].url)
  assert.equal(calls[2].config, calls[1].config)
})

test('failed reads stop after one switch and never unlock writes', async () => {
  const { request, calls } = await client([1, 2, 3])
  await assert.rejects(request(read))
  await assert.rejects(request(report))
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0].url, calls[1].url)
})

test('onion mode never leaks a failed read to another entry', async () => {
  const { request, calls } = await client([1, 2, 3], true)
  await assert.rejects(request(read))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, nodes[0].entry + '/ohttp')
})

test('privacy default prevents even an initial retry',async()=>{
  const calls=[];
  const request=await createNetworkClient({directory:signed(), trust, preferred:nodes[0].entry,
    clock:()=>now, send:async(a,c,url)=>{calls.push(url);throw Error('offline')}});
  await assert.rejects(request(read));
  assert.deepEqual(calls,[nodes[0].entry+'/ohttp']);
});
