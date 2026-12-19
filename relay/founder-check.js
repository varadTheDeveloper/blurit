import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createNetworkClient } from './network-client.js'
import { createSecret, makeReceipt } from './author-client.js'
import { verifyProfile } from './portable.js'
import { verifyOpenDirectory } from './open-network.js'

const cwd = fileURLToPath(new URL('.', import.meta.url))
const host = '127.0.0.1'
const network = `blurit-founder-${randomBytes(8).toString('hex')}`
const children = new Set(), reservations = new Set()
const controller = new AbortController()
const { signal } = controller
const wait = ms => sleep(ms, undefined, { signal })
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const started = performance.now()
const result = { ok: false, sites: 3, candidates: 0, offline: 0,
  profiles: 0, published: 0, replicated: 0, deleted: 0, ohttpRequests: 0 }
const env = { BLURIT_TEST_RUN: '1' }
for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR']) {
  if (process.env[key]) env[key] = process.env[key]
}
let root, phase = 'setup', closing = false
function fail() {
  result.failedPhase ??= phase
  controller.abort()
}
for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP', 'uncaughtException', 'unhandledRejection']) {
  process.on(event, fail)
}
const deadline = setTimeout(fail, 180_000)

async function reserve() {
  signal.throwIfAborted()
  const server = createServer(socket => socket.destroy())
  reservations.add(server)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host, port: 0, exclusive: true }, resolve)
  })
  const port = server.address().port
  assert.ok(port >= 1024)
  return { server, port, url: `http://${host}:${port}` }
}

async function release(server) {
  if (reservations.delete(server)) await new Promise(resolve => server.close(resolve))
}

function launch(...args) {
  signal.throwIfAborted()
  const child = spawn(process.execPath, ['blurit.js', ...args], {
    cwd, env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore']
  })
  children.add(child)
  child.runningSite = args[0] === 'run'
  child.stdin.on('error', () => {})
  child.on('error', () => { if (!closing) fail() })
  child.done = new Promise(resolve => child.once('close', code => {
    children.delete(child)
    if (child.runningSite && !child.expected && !closing) fail()
    resolve(code)
  }))
  return child
}

async function cli(...args) {
  const child = launch(...args)
  child.stdin.end()
  assert.equal(await child.done, 0)
  signal.throwIfAborted()
}

async function stop(child) {
  if (!children.has(child)) return
  child.expected = true
  if (child.runningSite) child.stdin.end('stop\n')
  else child.kill('SIGTERM')
  const force = setTimeout(() => child.kill('SIGKILL'), 8000)
  try {
    const code = await child.done
    if (child.runningSite) assert.equal(code, 0)
  } finally { clearTimeout(force) }
}

async function ready(url) {
  const until = performance.now() + 25_000
  while (performance.now() < until) {
    signal.throwIfAborted()
    try {
      const response = await fetch(url, { redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) })
      await response.body?.cancel()
      if (response.ok) return
    } catch { signal.throwIfAborted() }
    await wait(200)
  }
  throw Error('Startup timeout')
}

function offline(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port })
    socket.setTimeout(1500)
    socket.once('connect', () => { socket.destroy(); reject(Error('Still online')) })
    socket.once('timeout', () => { socket.destroy(); reject(Error('Probe timeout')) })
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error))
  })
}

const peers = site => json(join(site.dir, 'peers.json')).peers
const row = (site, peer) => peers(site).find(p => p.invite.card.origin === peer.origin)

async function start(name) {
  phase = `startup ${name}`
  const dir = join(root, name)
  const publisher = await reserve(), entry = await reserve()
  await cli('init', dir, network, publisher.url, entry.url, '--share')
  const file = join(dir, 'invitation.json')
  const invite = json(file)
  assert.equal(invite.share, true)
  assert.equal(invite.card.url, publisher.url)
  assert.equal(invite.card.entry, entry.url)
  const site = { dir, file, publisher, entry, origin: invite.card.origin }
  await cli('list', dir)
  assert.deepEqual(peers(site), [])
  await Promise.all([release(publisher.server), release(entry.server)])
  site.child = launch('run', dir)
  await ready(`${publisher.url}/relay/v4/identity`)
  await ready(`${entry.url}/`)
  assert.ok(statSync(join(dir, 'board.sqlite')).size > 0)
  return site
}

async function follow(site, peer, manual = true) {
  if (manual) await cli('import', site.dir, peer.file)
  assert.equal(row(site, peer)?.mode, 'candidate')
  await cli('follow', site.dir, peer.origin)
  assert.equal(row(site, peer)?.mode, 'follow')
  const until = performance.now() + 15_000
  while (performance.now() < until) {
    try { if (json(join(site.dir, 'runtime.json')).following.includes(peer.origin)) return } catch {}
    await wait(100)
  }
  throw Error('Timed out applying follow')
}

async function profile(site, survivors, founder) {
  const file = join(site.dir, 'cold-profile.json')
  await cli('profile', site.dir, file)
  const { trust, directory, policy } = await verifyProfile(json(file))
  const doc = await verifyOpenDirectory(directory, trust)
  assert.equal(doc.network, network)
  for (const peer of survivors) {
    const node = doc.nodes.find(n => n.origin === peer.origin)
    assert.equal(node?.url, peer.publisher.url)
    assert.equal(node?.entry, peer.entry.url)
  }
  for (const node of doc.nodes) {
    const peer = [...survivors, founder].find(p => p.origin === node.origin)
    assert.equal(node.url, peer?.publisher.url)
    assert.equal(node.entry, peer?.entry.url)
  }
  site.client = await createNetworkClient({ trust, directory, policy, preferred: site.entry.url,
    requireRead: false, allowSwitch: () => false,
    onChange: ({ entry }) => assert.equal(entry, site.entry.url) })
  result.profiles++
}

async function request(site, operation) {
  while (site.next > performance.now()) await wait(Math.ceil(site.next - performance.now()))
  signal.throwIfAborted()
  result.ohttpRequests++
  try { return await operation(site.client) }
  finally { site.next = performance.now() + 15_250 }
}

async function run() {
  root = mkdtempSync(join(tmpdir(), 'blurit-founder-'))
  const a = await start('A'), c = await start('C'), b = await start('B')
  assert.equal(new Set([a.origin, b.origin, c.origin]).size, 3)
  phase = 'manual introductions'
  await cli('import', b.dir, a.file)
  assert.equal(row(b, a)?.mode, 'candidate')
  await follow(a, c)
  await follow(b, a, false)
  phase = 'candidate discovery'
  await cli('poll', b.dir)
  await cli('list', b.dir)
  assert.equal(row(b, c)?.mode, 'candidate')
  assert.equal(row(b, c).source, a.origin)
  assert.deepEqual(peers(b).filter(p => p.mode === 'follow').map(p => p.invite.card.origin), [a.origin])
  for (const url of [b.publisher.url,b.entry.url]) {
    const hidden = await fetch(url+'/relay/v2/directory')
    assert.equal(hidden.status,404)
  }
  const assets=await fetch(b.entry.url+'/app.js')
  assert.equal(assets.status,200)
  assert.ok(!(await assets.text()).includes(c.entry.url))
  const copy=await fetch(b.publisher.url+'/relay/v2/snapshot/'+c.origin)
  assert.equal(copy.status,404)
  result.candidates++
  await follow(b, c, false)
  await follow(c, b)
  phase = 'founder shutdown'
  await stop(a.child)
  const checkOffline = () => Promise.all([offline(a.publisher.port), offline(a.entry.port)])
  await checkOffline()
  result.offline++
  phase = 'cold profiles'
  const survivors = [b, c]
  await Promise.all(survivors.map(site => profile(site, survivors, a)))
  phase = 'publication'
  const text = `Founder check ${randomBytes(16).toString('hex')}`
  const { secret, deleteHash } = await createSecret()
  const ack = await request(b, client => client({ action: 'post', text, deleteHash }))
  const receipt = makeReceipt(ack, secret)
  assert.equal(receipt.origin, b.origin)
  assert.equal(receipt.network, network)
  result.published++
  async function read(deleted) {
    await wait(18_000)
    await checkOffline()
    await Promise.all(survivors.map(async site => {
      const page = await request(site, client => client({ action: 'read', offset: 0 }))
      assert.equal(page.more, false)
      assert.equal(page.posts.length, deleted ? 0 : 1)
      if (!deleted) {
        assert.equal(page.posts[0].id, receipt.id)
        assert.equal(page.posts[0].origin, b.origin)
        assert.equal(page.posts[0].text, text)
      }
      result[deleted ? 'deleted' : 'replicated']++
    }))
  }
  phase = 'signed replication'
  await read(false)
  phase = 'receipt deletion'
  const deletion = await request(b, client => client.deletePost(receipt, route =>
    route.entry === b.entry.url && route.origin === b.origin && route.id === receipt.id))
  assert.equal(deletion.ok, true)
  phase = 'deletion propagation'
  await read(true)
  assert.equal(children.size, 2)
}

try {
  await Promise.race([run(), new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }))])
} catch (err) { if(process.env.DEBUG_FOUNDER) console.error(err); fail() }
finally {
  closing = true
  clearTimeout(deadline)
  controller.abort()
  phase = 'cleanup'
  const cleanup = await Promise.allSettled([...Array.from(children, stop), ...Array.from(reservations, release)])
  if (cleanup.some(item => item.status === 'rejected')) fail()
  try { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) }
  catch { fail() }
  result.ok = !result.failedPhase
  result.elapsedMs = Math.round(performance.now() - started)
  process.exitCode = result.ok ? 0 : 1
  console.log(JSON.stringify(result))
}
