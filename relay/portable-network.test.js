import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newGatewayKey } from './gateway.js'
import { directoryPayload } from './directory.js'
import { openCardPayload, openFromCards } from './open-network.js'
import { writeProfile } from './portable-build.js'
import { verifyProfile } from './portable.js'
import { createNetworkClient } from './network-client.js'

const network = 'portable-test'

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    key: publicKey.export({ format: 'jwk' }).x,
    secret: privateKey.export({ format: 'jwk' }).d,
    sign: payload => sign(null, payload, privateKey).toString('base64url')
  }
}

async function fixture(open) {
  const publishers = Array.from({ length: 3 }, signer)
  const gateways = await Promise.all(publishers.map(() => newGatewayKey()))
  const nodes = publishers.map(({ key }, i) => ({
    origin: key,
    url: `https://publisher${i}.example`,
    entry: `https://entry${i}.example`,
    config: Buffer.concat([
      Buffer.from('004a010010', 'hex'),
      Buffer.from(gateways[i].pub, 'base64'),
      Buffer.from('000400010001', 'hex')
    ]).toString('base64')
  }))
  const secrets = [...publishers, ...gateways].map(item => item.secret)
  if (open) {
    const cards = nodes.map((node, i) => {
      const card = { v: 3, network, ...node }
      return { ...card, sig: publishers[i].sign(openCardPayload(card)) }
    })
    return { ...await openFromCards(cards), secrets }
  }

  const voters = Array.from({ length: 3 }, signer)
  const trust = { network, keys: voters.map(v => v.key), minimum: 12 }
  const issued = Date.now() - 1000
  const directory = {
    v: 2, network, version: 12, issued, expires: issued + 3_600_000,
    nodes, signatures: []
  }
  directory.signatures = voters.slice(0, 2).map(v => ({
    key: v.key, sig: v.sign(directoryPayload(directory))
  }))
  return { trust, directory, secrets: [...secrets, ...voters.map(v => v.secret)] }
}

async function profileFor(t, open) {
  const { trust, directory, secrets } = await fixture(open)
  const dir = await mkdtemp(join(tmpdir(), 'blurit-portable-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const seeds = [directory.nodes[2].entry, directory.nodes[0].entry]
  const env = {
    ENTRY_URL: seeds[1], GATEWAY_SECRET: secrets[3],
    PRIVATE_KEY: secrets[0], ADMIN_TOKEN: 'private-test-token'
  }
  for (const [name, value] of Object.entries({ trust, directory, seeds })) {
    const path = join(dir, `${name}.json`)
    await writeFile(path, JSON.stringify(value))
    env[`${name.toUpperCase()}_FILE`] = path
  }

  const output = join(dir, 'profile.json')
  await writeProfile(output, env)
  const raw = await readFile(output, 'utf8')
  for (const secret of [...secrets, env.ADMIN_TOKEN])
    assert.equal(raw.includes(secret), false)
  const profile = JSON.parse(raw)
  assert.deepEqual(profile, {
    trust, directory, preferred: seeds[1], onion: false, static: true, seeds
  })
  await assert.rejects(writeProfile(output, env), { code: 'EEXIST' })
  await assert.rejects(writeProfile(join(dir, 'bad.json'), {
    ...env, ENTRY_URL: directory.nodes[1].entry
  }))
  return profile
}

function offline(t) {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected network request')
  })
  t.after(() => assert.equal(fetch.mock.callCount(), 0))
}

for (const open of [true, false]) {
  const mode = open ? 'open' : 'voted'

  test(`${mode} public profile round-trips locally and rejects tampering`, async t => {
    offline(t)
    const profile = await profileFor(t, open)
    const verified = await verifyProfile(profile)
    assert.deepEqual(verified, profile)
    assert.notEqual(verified.seeds, profile.seeds)
    if (open) {
      assert.deepEqual(verified.trust.origins, verified.directory.nodes.map(n => n.origin))
    } else {
      assert.ok(verified.trust.minimum > verified.trust.keys.length)
    }

    const mutations = [
      p => { p.secret = 'unexpected' },
      p => { p.trust.extra = true },
      p => { p.directory.extra = true },
      p => { p.directory.nodes[0].extra = true },
      p => { p.onion = true },
      p => { p.static = false },
      p => { p.trust.network = 'another-network' },
      p => { p.seeds = [] },
      p => { p.seeds.push(p.preferred) },
      p => { p.seeds.push('https://unknown.example') },
      p => { p.preferred = p.directory.nodes[1].entry },
      p => { p.directory.nodes[0].url = 'https://changed.example' },
      p => {
        const entry = 'https://changed.example'
        p.directory.nodes[0].entry = p.preferred = p.seeds[1] = entry
        if (open) p.directory.cards[0].entry = entry
      },
      p => {
        const proofs = open ? p.directory.cards : p.directory.signatures
        proofs[0].sig = proofs[1].sig
      },
      open
        ? p => { p.trust.origins[0] = signer().key }
        : p => { p.trust.minimum++ },
      open
        ? p => { p.directory.cards.pop() }
        : p => { p.directory.signatures.pop() }
    ]
    for (const mutate of mutations) {
      const invalid = structuredClone(profile)
      mutate(invalid)
      await assert.rejects(verifyProfile(invalid), Error, mutate.toString())
    }
    for (const invalid of [null, [], {}, 'profile'])
      await assert.rejects(verifyProfile(invalid))
  })

  test(`${mode} entry switching requires opt-in and stays within approved seeds`, async t => {
    offline(t)
    const profile = await verifyProfile(await profileFor(t, open))
    const [first, , alternate] = profile.directory.nodes
    const read = { action: 'read', offset: 0 }
    const page = { version: profile.directory.version, posts: [], more: false }

    for (const [optIn, succeed] of [[false, false], [true, true], [true, false]]) {
      const calls = []
      const selected = []
      const request = await createNetworkClient({
        ...profile,
        allowSwitch: () => optIn,
        onChange: ({ entry }) => selected.push(entry),
        send: async (body, config, url) => {
          calls.push({ config, url })
          if (succeed && url === `${alternate.entry}/ohttp`) return page
          throw Error('Synthetic entry failure')
        }
      })
      assert.deepEqual(calls, [])
      assert.deepEqual(selected, [first.entry])
      if (succeed) assert.deepEqual(await request(read), page)
      else await assert.rejects(request(read))
      if (optIn && !succeed) await assert.rejects(request(read))

      const expected = optIn ? [first, alternate] : [first]
      assert.deepEqual(selected, expected.map(n => n.entry))
      assert.deepEqual(calls, expected.map(n => ({
        config: n.config, url: `${n.entry}/ohttp`
      })))
    }
  })
}
