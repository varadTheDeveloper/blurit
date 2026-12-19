import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { directoryPayload } from './directory.js'
import { createNetworkClient } from './network-client.js'
import { createSecret, makeReceipt, parseReceipt, deletionRoute } from './author-client.js'

const now = 1800000000000
const network = 'blurit-test'
const id = 'a'.repeat(64)
const secret = 'b'.repeat(64)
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
const receipt = { id, secret, origin: nodes[1].origin, network }

function signed(members = nodes) {
  const doc = {
    v: 2, network, version: 1, issued: now - 1000,
    expires: now + 86400000, nodes: structuredClone(members), signatures: []
  }
  doc.signatures = voters.slice(0, 2).map(({ key, privateKey }) => ({
    key, sig: sign(null, directoryPayload(doc), privateKey).toString('base64url')
  }))
  return doc
}

const read = { action: 'read', offset: 0 }
const page = { posts: [], more: false, version: 1 }
const ack = { ok: true, version: 1 }

async function setup({ onion = false, members = nodes, respond, clock = () => now } = {}) {
  const calls = []
  const request = await createNetworkClient({
    directory: signed(members), trust, preferred: members[0].entry,
    onion, clock, allowSwitch: () => true,
    send: async (action, config, url) => {
      calls.push({ action, config, url })
      if (respond) return respond(action, calls.length)
      return action.action === 'read' ? page : ack
    }
  })
  return { request, calls }
}

test('fresh 32-byte secrets hash their lowercase hexadecimal text', async () => {
  const first = await createSecret()
  const second = await createSecret()
  assert.match(first.secret, /^[0-9a-f]{64}$/)
  assert.match(first.deleteHash, /^[0-9a-f]{64}$/)
  assert.notEqual(first.secret, second.secret)
  assert.equal(first.deleteHash, createHash('sha256').update(first.secret, 'utf8').digest('hex'))
  assert.notEqual(first.deleteHash,
    createHash('sha256').update(Buffer.from(first.secret, 'hex')).digest('hex'))
})

test('receipt survives a JSON round trip and excludes post text and endpoints', () => {
  const saved = makeReceipt({ ...ack, ...receipt, text: 'private', entry: 'untrusted' }, secret)
  assert.deepEqual(saved, receipt)
  assert.deepEqual(parseReceipt(JSON.stringify(saved)), receipt)
  assert.deepEqual(Object.keys(saved).sort(), ['id', 'network', 'origin', 'secret'])
})

test('rejects malformed, incomplete and extended receipts', () => {
  for (const invalid of [
    null, [], '', '{', 'x'.repeat(2049), { ...receipt, secret: undefined },
    { ...receipt, id: id.toUpperCase() }, { ...receipt, secret: '0'.repeat(63) },
    { ...receipt, secret: secret.toUpperCase() }, { ...receipt, origin: 'https://example.com' },
    { ...receipt, network: '' }, { ...receipt, network: 'bad\nnetwork' },
    { ...receipt, entry: nodes[0].entry }, { ...receipt, text: 'extra' }
  ]) assert.throws(() => parseReceipt(invalid))
  assert.throws(() => makeReceipt({ ...receipt, ok: false }, secret))
})

test('route uses the paired directory entry and rejects foreign or unavailable origins', () => {
  const doc = signed()
  const route = deletionRoute(receipt, doc)
  assert.deepEqual(route.node, nodes[1])
  assert.deepEqual(route.action, { action: 'delete', id, secret })
  assert.throws(() => deletionRoute({ ...receipt, network: 'other' }, doc))
  assert.throws(() => deletionRoute({ ...receipt, origin: keypair().key }, doc))
  assert.throws(() => deletionRoute(receipt, doc, nodes[0].entry))
})

test('publication binds its receipt to the successful route after read failover', async () => {
  const { request, calls } = await setup({
    respond: (action, count) => {
      if (count === 1) throw Error('offline')
      if (action.action === 'read') return page
      return { ...ack, id, origin: nodes[2].origin, network: 'wrong' }
    }
  })
  await request(read)
  const generated = await createSecret()
  const result = await request({
    action: 'post', text: 'hello', deleteHash: generated.deleteHash
  })
  assert.deepEqual(makeReceipt(result, generated.secret), {
    id, secret: generated.secret, origin: nodes[1].origin, network
  })
  assert.deepEqual(calls[2].action, {
    action: 'post', text: 'hello', deleteHash: generated.deleteHash, network, version: 1
  })
  assert.equal(calls[2].config, nodes[1].config)
  assert.equal(JSON.stringify(calls).includes(generated.secret), false)
})

test('legacy posts accept the original acknowledgement without a post ID', async () => {
  const { request } = await setup()
  await request(read)
  assert.deepEqual(await request({ action: 'post', text: 'hello' }), ack)
})

test('deletable posts require a valid hash and confirmed lowercase ID', async () => {
  const { request, calls } = await setup()
  await request(read)
  await assert.rejects(request({ action: 'post', text: 'hello', deleteHash: 'bad' }))
  assert.equal(calls.length, 1)
  await assert.rejects(request({ action: 'post', text: 'hello', deleteHash: id }))
  assert.equal(calls.length, 2)
})

test('deletion requires a read and explicit consent for the paired entry', async () => {
  const { request, calls } = await setup()
  await assert.rejects(request.deletePost(receipt, () => true))
  await request(read)
  await assert.rejects(request({ action: 'delete', id, secret }))
  for (const consent of [undefined, () => false, () => 'yes']) {
    assert.deepEqual(await request.deletePost(receipt, consent), { ok: false, cancelled: true })
  }
  assert.equal(calls.length, 1)
  const result = await request.deletePost(JSON.stringify(receipt), target => {
    assert.deepEqual(target, { entry: nodes[1].entry, origin: nodes[1].origin, id })
    return true
  })
  assert.deepEqual(result, ack)
  assert.deepEqual(calls[1], {
    action: { action: 'delete', id, secret, network, version: 1 },
    config: nodes[1].config,
    url: nodes[1].entry + '/ohttp'
  })
  assert.equal(calls[1].url.includes(secret), false)
  await request({ action: 'report', id })
  assert.equal(calls[2].url, nodes[0].entry + '/ohttp')
})

test('a pasted receipt uses the current verified pairing after entry rotation', async () => {
  const members = structuredClone(nodes)
  members[1].entry = 'http://127.0.0.1:8299'
  members[1].config = randomBytes(76).toString('base64')
  const { request, calls } = await setup({ members })
  await request(read)
  await request.deletePost(JSON.stringify(receipt), () => true)
  assert.equal(calls[1].url, members[1].entry + '/ohttp')
  assert.equal(calls[1].config, members[1].config)
})

test('wrong networks and absent publishers never prompt or send', async () => {
  const { request, calls } = await setup()
  await request(read)
  let prompts = 0
  for (const invalid of [
    { ...receipt, network: 'other' },
    { ...receipt, origin: keypair().key },
    { ...receipt, entry: nodes[2].entry }
  ]) {
    await assert.rejects(request.deletePost(invalid, () => {
      prompts++
      return true
    }))
  }
  assert.equal(prompts, 0)
  assert.equal(calls.length, 1)
})

test('onion mode refuses another publisher even with permission', async () => {
  const { request, calls } = await setup({ onion: true })
  await request(read)
  await assert.rejects(request.deletePost(receipt, () => true))
  assert.equal(calls.length, 1)
  await request.deletePost({ ...receipt, origin: nodes[0].origin }, () => true)
  assert.equal(calls[1].url, nodes[0].entry + '/ohttp')
})

test('failed deletion is never retried and requires another read', async () => {
  const { request, calls } = await setup({
    respond: action => {
      if (action.action === 'delete') throw Error('offline')
      return page
    }
  })
  await request(read)
  await assert.rejects(request.deletePost(receipt, () => true))
  await assert.rejects(request.deletePost(receipt, () => true))
  assert.equal(calls.length, 2)
  assert.equal(calls[1].url, nodes[1].entry + '/ohttp')
})

test('directory expiry during consent prevents sending the secret', async () => {
  let time = now
  const { request, calls } = await setup({ clock: () => time })
  await request(read)
  await assert.rejects(request.deletePost(receipt, () => {
    time += 86400000
    return true
  }))
  assert.equal(calls.length, 1)
})

test('unconfirmed deletion responses are rejected without failover', async () => {
  for (const response of [{ ok: false, version: 1 }, { ok: true, version: 2 }, null]) {
    const { request, calls } = await setup({
      respond: action => action.action === 'read' ? page : response
    })
    await request(read)
    await assert.rejects(request.deletePost(receipt, () => true))
    assert.equal(calls.length, 2)
  }
})
