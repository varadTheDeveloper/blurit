import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { once } from 'node:events'
import { directoryPayload } from './directory.js'
import { buildStatic, staticNetwork } from './static-build.js'
import { refreshNetwork } from './browser-discovery.js'
import { createStaticServer } from './static-server.js'

function fixture() {
  const voters = Array.from({ length: 3 }, () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    return { key: publicKey.export({ format: 'jwk' }).x, privateKey }
  })
  const trust = {
    network: 'static-test',
    keys: voters.map(v => v.key),
    minimum: 1
  }
  const nodes = Array.from({ length: 3 }, (_, i) => ({
    origin: randomBytes(32).toString('base64url'),
    url: `https://publisher${i}.example.test`,
    entry: `https://entry${i}.example.test`,
    config: randomBytes(76).toString('base64')
  }))
  const seeds = nodes.map(n => n.entry)
  const now = Date.now()
  function signed(version = 1, overrides = {}) {
    const doc = {
      v: 2, network: trust.network, version,
      issued: now - 10000, expires: now + 86400000,
      nodes: structuredClone(nodes), ...overrides, signatures: []
    }
    doc.signatures = voters.slice(0, 2).map(({ key, privateKey }) => ({
      key, sig: sign(null, directoryPayload(doc), privateKey).toString('base64url')
    }))
    return doc
  }
  const network = {
    trust, directory: signed(), preferred: seeds[0],
    onion: false, static: true, seeds
  }
  return { trust, nodes, seeds, signed, network, now }
}

async function files(t) {
  const root = await mkdtemp(join(tmpdir(), 'blurit-static-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const f = fixture()
  const env = {
    TRUST_FILE: join(root, 'trust.json'),
    DIRECTORY_FILE: join(root, 'directory.json'),
    SEEDS_FILE: join(root, 'seeds.json')
  }
  const put = (name, value) => writeFile(env[name], JSON.stringify(value))
  await Promise.all([
    put('TRUST_FILE', f.trust),
    put('DIRECTORY_FILE', f.network.directory),
    put('SEEDS_FILE', f.seeds)
  ])
  return { ...f, env, put, out: join(root, 'nested', 'site') }
}

function storage(t, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  })
}

const offline = async () => { throw Error('offline') }

test('builder selects the preferred approved entry and exposes only public fields', async t => {
  const { env, network, seeds } = await files(t)
  assert.deepEqual(await staticNetwork(env), network)
  const selected = await staticNetwork({
    ...env, ENTRY_URL: seeds[1], ENTRY_TOKEN: 'private', PUBLIC_CONFIG: 'ignored'
  })
  assert.deepEqual(selected, { ...network, preferred: seeds[1] })
})

test('builder requires all three input files and rejects onion mode', async t => {
  const { env } = await files(t)
  for (const name of Object.keys(env))
    await assert.rejects(staticNetwork({ ...env, [name]: undefined }))
  await assert.rejects(staticNetwork({ ...env, ONION_ONLY: '1' }))
  await assert.rejects(buildStatic('', env))
})

test('builder rejects unsigned, duplicate, malformed and publisher seeds', async t => {
  const { env, seeds, nodes, put } = await files(t)
  for (const value of [
    null, [], {}, [seeds[0], seeds[0]], [nodes[0].url],
    [seeds[0] + '/'], ['https://unknown.example.test'],
    ['https://example.onion'], [{ entry: seeds[0] }], [null]
  ]) {
    await put('SEEDS_FILE', value)
    await assert.rejects(staticNetwork(env))
  }
  await put('SEEDS_FILE', [seeds[0]])
  for (const entry of [seeds[1], nodes[0].url, '', seeds[0] + '/'])
    await assert.rejects(staticNetwork({ ...env, ENTRY_URL: entry }))
})

test('builder rejects expired, tampered, under-signed and untrusted input', async t => {
  const { env, signed, now, put, trust } = await files(t)
  const tampered = signed()
  tampered.nodes[0].config = randomBytes(76).toString('base64')
  const minority = signed()
  minority.signatures.pop()
  for (const doc of [signed(1, { expires: now - 1 }), tampered, minority]) {
    await put('DIRECTORY_FILE', doc)
    await assert.rejects(staticNetwork(env))
  }
  await put('DIRECTORY_FILE', signed())
  await put('TRUST_FILE', { ...trust, minimum: 2 })
  await assert.rejects(staticNetwork(env))
  await put('TRUST_FILE', { ...trust, secret: 'unexpected' })
  await assert.rejects(staticNetwork(env))
})

test('build emits relative assets without environment secrets and supports rebuilding', async t => {
  const { env, out, seeds } = await files(t)
  const secret = randomBytes(32).toString('hex')
  const settings = {
    ...env, ENTRY_URL: seeds[1], ENTRY_TOKEN: secret,
    PRIVATE_KEY: secret, PUBLISHER_URL: `https://${secret}.example.test`
  }
  await buildStatic(out, settings)
  await buildStatic(out, settings)
  assert.deepEqual((await readdir(out)).sort(), ['app.js', 'index.html', 'style.css'])
  const html = await readFile(join(out, 'index.html'), 'utf8')
  assert.match(html, /href="\.\/style\.css"/)
  assert.match(html, /src="\.\/app\.js"/)
  assert.doesNotMatch(html, /(?:href|src)="\//)
  for (const name of await readdir(out)) {
    const contents = await readFile(join(out, name), 'utf8')
    assert.ok(contents.length > 0)
    assert.ok(!contents.includes(secret))
    assert.ok(!contents.includes(env.TRUST_FILE))
  }
})

test('non-static clients remain unchanged and make no discovery requests', async () => {
  const { network } = fixture()
  const ordinary = { ...network, static: false }
  const fetcher = () => assert.fail('unexpected request')
  assert.equal(await refreshNetwork(ordinary, { fetcher }), ordinary)
  assert.equal(await refreshNetwork(null, { fetcher }), null)
})

test('discovery defaults to the preferred entry and uses privacy-preserving GET', async t => {
  storage(t, undefined)
  const { network, seeds, signed } = fixture()
  const calls = []
  const latest = signed(2)
  const result = await refreshNetwork({ ...network, preferred: seeds[1] }, {
    allowSwitch: 'true',
    fetcher: async (url, init) => {
      calls.push({ url, init })
      return Response.json(latest)
    }
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, seeds[1] + '/relay/v2/directory')
  const { init } = calls[0]
  assert.equal(init.method, 'GET')
  assert.equal(init.redirect, 'error')
  assert.equal(init.credentials, 'omit')
  assert.equal(init.referrerPolicy, 'no-referrer')
  assert.equal(init.cache, 'no-store')
  assert.deepEqual(result.directory, latest)
  assert.equal(result.preferred, seeds[1])
})

test('explicit switching discovers only approved entries and selects the highest version', async t => {
  storage(t, undefined)
  const { network, seeds, signed } = fixture()
  const calls = []
  const result = await refreshNetwork({ ...network, seeds: seeds.slice(0, 2) }, {
    allowSwitch: true,
    fetcher: async url => {
      calls.push(url)
      return Response.json(signed(url.startsWith(seeds[1]) ? 3 : 2))
    }
  })
  assert.deepEqual(calls.sort(), seeds.slice(0, 2).map(s => s + '/relay/v2/directory').sort())
  assert.equal(result.directory.version, 3)
})

test('onion mode, invalid pins and unapproved seeds fail before fetching', async t => {
  storage(t, undefined)
  const { network, nodes, seeds } = fixture()
  let calls = 0
  const fetcher = async () => { calls++; return offline() }
  const bad = structuredClone(network.directory)
  bad.version++
  for (const patch of [
    { onion: true }, { directory: bad }, { seeds: [nodes[0].url] },
    { seeds: [...seeds, 'https://unknown.example.test'] },
    { preferred: nodes[0].url }, { seeds: [seeds[0], seeds[0]] }
  ]) {
    await assert.rejects(refreshNetwork({ ...network, ...patch }, { fetcher, allowSwitch: true }))
  }
  assert.equal(calls, 0)
})

test('redirects and invalid directory responses cannot replace verified state', async t => {
  storage(t, undefined)
  const { network, signed } = fixture()
  const redirect = Response.json(signed(2))
  Object.defineProperty(redirect, 'redirected', { value: true })
  const tampered = signed(3)
  tampered.version++
  for (const response of [redirect, Response.json(tampered), new Response('invalid')]) {
    const result = await refreshNetwork(network, { fetcher: async () => response })
    assert.equal(result.directory.version, 1)
  }
})

test('public cache is trust-scoped, verified and prevents rollback', async t => {
  const values = new Map()
  storage(t, {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value)
  })
  const a = fixture()
  const b = fixture()
  const latest = a.signed(4)
  await refreshNetwork({ ...a.network, secret: 'never-cache-this' }, {
    fetcher: async () => Response.json(latest)
  })
  assert.equal(values.size, 1)
  assert.deepEqual(JSON.parse([...values.values()][0]), latest)
  const result = await refreshNetwork(a.network, {
    fetcher: async () => Response.json(a.signed(2))
  })
  assert.equal(result.directory.version, 4)
  const other = await refreshNetwork(b.network, { fetcher: offline })
  assert.equal(other.directory.version, 1)
  assert.equal(values.size, 2)
})

test('expired verified cache establishes a floor even when the bundle is still valid', async t => {
  const { network, signed, now } = fixture()
  let value = JSON.stringify(signed(5, { expires: now - 1 }))
  storage(t, {
    getItem: () => value,
    setItem: (_, next) => { value = next }
  })
  await assert.rejects(refreshNetwork(network, {
    fetcher: async () => Response.json(signed(4))
  }))
  assert.equal(JSON.parse(value).version, 5)
  const result = await refreshNetwork(network, {
    fetcher: async () => Response.json(signed(6))
  })
  assert.equal(result.directory.version, 6)
})

test('expired bundle requires a valid fresh successor', async t => {
  storage(t, undefined)
  const { network, signed, now } = fixture()
  const expired = { ...network, directory: signed(2, { expires: now - 1 }) }
  await assert.rejects(refreshNetwork(expired, { fetcher: offline }))
  const result = await refreshNetwork(expired, {
    fetcher: async () => Response.json(signed(3))
  })
  assert.equal(result.directory.version, 3)
})

test('corrupt or unavailable storage falls back to verified state', async t => {
  const { network, signed } = fixture()
  const invalid = signed(9)
  invalid.signatures = []
  let blocked = false
  storage(t, {
    getItem() {
      if (blocked) throw Error('storage disabled')
      return JSON.stringify(invalid)
    },
    setItem() { throw Error('storage disabled') }
  })
  const fresh = await refreshNetwork(network, {
    fetcher: async () => Response.json(signed(2))
  })
  assert.equal(fresh.directory.version, 2)
  blocked = true
  const result = await refreshNetwork(network, { fetcher: offline })
  assert.equal(result.directory.version, 2)
})

test('conflicting signed versions fail closed', async t => {
  const { network, signed, now } = fixture()
  storage(t, {
    getItem: () => JSON.stringify(signed(1, { expires: now + 50000 })),
    setItem() {}
  })
  await assert.rejects(refreshNetwork(network, { fetcher: offline }), /Conflicting/)
})

test('removed preferred entry requires consent and is never contacted as a publisher', async t => {
  storage(t, undefined)
  const { network, nodes, seeds, signed } = fixture()
  const changed = structuredClone(nodes)
  changed[0].url = seeds[0]
  changed[0].entry = 'https://replacement.example.test'
  const latest = signed(2, { nodes: changed })
  await assert.rejects(refreshNetwork(network, {
    fetcher: async () => Response.json(latest)
  }), /unavailable/)
  const calls = []
  const result = await refreshNetwork(network, {
    allowSwitch: true,
    fetcher: async url => { calls.push(url); return offline() }
  })
  assert.equal(result.preferred, seeds[1])
  assert.deepEqual(result.seeds, seeds.slice(1))
  assert.deepEqual(calls.sort(), seeds.slice(1).map(s => s + '/relay/v2/directory').sort())
})

test('loopback server serves only exact static routes and checks Host and methods', async t => {
  const root = await mkdtemp(join(tmpdir(), 'blurit-server-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of ['index.html', 'app.js', 'style.css', 'private.json'])
    await writeFile(join(root, name), name)
  const server = await createStaticServer(root)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port, address } = server.address()
  assert.equal(address, '127.0.0.1')

  function get(path, method = 'GET', host = `127.0.0.1:${port}`) {
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, path, method, headers: { Host: host }
      }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end()
    })
  }

  for (const path of ['/', '/index.html', '/app.js', '/style.css']) {
    const res = await get(path)
    assert.equal(res.status, 200)
    assert.equal(res.body, path === '/' ? 'index.html' : path.slice(1))
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.equal(res.headers['referrer-policy'], 'no-referrer')
    assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/)
    const head = await get(path, 'HEAD')
    assert.equal(head.status, 200)
    assert.equal(head.body, '')
    assert.equal(head.headers['content-length'], res.headers['content-length'])
  }
  for (const path of [
    '/private.json', '/app.js?v=1', '/%61pp.js', '/nested/../app.js',
    '//app.js', '/index.html/', '/relay/v2/directory', '/ohttp'
  ]) assert.equal((await get(path)).status, 404)
  assert.equal((await get('/', 'POST')).status, 405)
  assert.equal((await get('/', 'GET', 'attacker.example.test')).status, 403)
})
