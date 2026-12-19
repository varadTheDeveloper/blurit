import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readBook } from './book-io.js'
import { verifyOpenDirectory } from './open-network.js'

const cli = fileURLToPath(new URL('./blurit.js', import.meta.url))

function invoke(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}

function success(...args) {
  const result = invoke(...args)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function failure(...args) {
  const result = invoke(...args)
  assert.notEqual(result.status, 0)
  assert.ok(result.stderr.trim())
  return result
}

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'blurit-cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function init(dir, port, ...flags) {
  return success('init', dir, 'cli-test',
    `http://127.0.0.1:${port}`,
    `http://127.0.0.1:${port + 1}`,
    ...flags)
}

async function json(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

function invitation(dir) {
  return join(dir, 'invitation.json')
}

test('help and invalid commands', async t => {
  const root = await workspace(t)
  const dir = join(root, 'missing')
  for (const args of [[], ['help'], ['-h'], ['--help']]) {
    const output = success(...args)
    assert.match(output, /Usage:/)
    assert.match(output, /--share/)
    assert.match(output, /unblock/)
    assert.match(output, /profile/)
  }

  for (const args of [
    ['unknown', dir],
    ['init', dir],
    ['init', dir, 'cli-test', 'https://a.example', 'https://b.example', '--bad'],
    ['list'],
    ['list', dir, 'extra'],
    ['import', dir],
    ['follow', dir],
    ['unfollow', dir, 'one', 'two'],
    ['profile', dir],
    ['poll', dir, '--share'],
    ['renew', dir, '--share', '--share'],
    ['revoke', dir, '--share'],
    ['rotate', dir, '--bad'],
    ['run', dir, 'extra'],
    ['dashboard', dir, 'extra']
  ]) {
    assert.equal(failure(...args).status, 2)
  }
  failure('list', dir)
  await assert.rejects(readFile(join(dir, 'peers.json')), { code: 'ENOENT' })
})

test('init creates a private identity and list exposes no secrets', async t => {
  const root = await workspace(t)
  const dir = join(root, 'my site')
  const output = init(dir, 31100)
  const book = await readBook(dir)
  const self = await json(invitation(dir))
  const secrets = await json(join(dir, 'secrets.private.json'))

  assert.deepEqual(book.self, self)
  assert.equal(book.network, 'cli-test')
  assert.equal(book.local, true)
  assert.equal(self.share, false)
  assert.equal(self.status, 'active')
  assert.deepEqual(book.peers, [])

  const listing = success('list', dir)
  const hash = createHash('sha256')
    .update(Buffer.from(self.card.origin, 'base64url'))
    .digest('hex')
  for (const text of [output, listing]) {
    assert.ok(text.includes(self.card.origin))
    assert.ok(text.replaceAll(':', '').includes(hash))
    assert.ok(!text.includes(secrets.token))
    assert.ok(!text.includes(secrets.admin))
    assert.doesNotMatch(text, /PRIVATE KEY/)
  }

  failure('init', dir, 'cli-test', 'http://127.0.0.1:31100',
    'http://127.0.0.1:31101')
  assert.deepEqual(await readBook(dir), book)
})

test('multiple offline imports require review and respect blocks', async t => {
  const root = await workspace(t)
  const a = join(root, 'a')
  const b = join(root, 'b')
  const c = join(root, 'c')
  init(a, 31200)
  init(b, 31202, '--share')
  init(c, 31204)

  const second = await json(invitation(b))
  const third = await json(invitation(c))
  assert.equal(second.share, true)
  assert.equal(third.share, false)

  success('import', a, invitation(b), invitation(c))
  const book = await readBook(a)
  assert.equal(book.peers.length, 2)
  for (const invite of [second, third]) {
    const row = book.peers.find(peer => peer.invite.card.origin === invite.card.origin)
    assert.ok(row)
    assert.equal(row.mode, 'candidate')
    assert.equal(row.source, 'manual')
    assert.equal(row.checked, 0)
    assert.deepEqual(row.invite, invite)
  }

  const origin = second.card.origin
  const mode = async () => (await readBook(a)).peers
    .find(peer => peer.invite.card.origin === origin).mode

  success('ignore', a, origin)
  assert.equal(await mode(), 'ignore')
  success('mute', a, origin)
  assert.equal(await mode(), 'mute')
  success('block', a, origin)
  assert.equal(await mode(), 'block')
  failure('follow', a, origin)
  assert.equal(await mode(), 'block')
  failure('unfollow', a, origin)
  assert.equal(await mode(), 'block')
  success('unblock', a, origin)
  assert.equal(await mode(), 'candidate')
  failure('follow', a, book.self.card.origin)
  assert.equal(await mode(), 'candidate')
})

test('failed batch import leaves the book unchanged and hides input', async t => {
  const root = await workspace(t)
  const a = join(root, 'a')
  const b = join(root, 'b')
  init(a, 31300)
  init(b, 31302)
  const before = await readBook(a)
  const bad = join(root, 'bad.json')
  const invite = await json(invitation(b))
  await writeFile(bad, JSON.stringify({ ...invite, share: !invite.share }))
  failure('import', a, invitation(b), bad)
  assert.deepEqual(await readBook(a), before)

  const secret = 'sensitive-input-that-must-never-be-logged'
  await writeFile(bad, secret)
  const result = failure('import', a, invitation(b), bad)
  assert.ok(!(result.stdout + result.stderr).includes(secret))
  assert.deepEqual(await readBook(a), before)
  success('import', a, invitation(b))
  assert.equal((await readBook(a)).peers.length, 1)
})

test('profile pins self, excludes candidates and never overwrites files', async t => {
  const root = await workspace(t)
  const a = join(root, 'a')
  const b = join(root, 'b')
  const file = join(root, 'portable.json')
  init(a, 31400, '--share')
  init(b, 31402, '--share')
  success('import', a, invitation(b))
  success('profile', a, file)

  const { self } = await readBook(a)
  const profile = await json(file)
  assert.deepEqual(Object.keys(profile).sort(),
    ['directory', 'onion', 'policy', 'preferred', 'seeds', 'static', 'trust'])
  assert.deepEqual(profile.trust, {
    mode: 'open',
    network: 'cli-test',
    origins: [self.card.origin]
  })
  assert.equal(profile.preferred, self.card.entry)
  assert.equal(profile.onion, false)
  assert.equal(profile.static, true)
  assert.deepEqual(profile.seeds, [self.card.entry])
  assert.deepEqual(profile.directory.cards, [self.card])
  await verifyOpenDirectory(profile.directory, profile.trust)

  const original = await readFile(file)
  failure('profile', a, file)
  assert.deepEqual(await readFile(file), original)

  const protectedFile = join(a, 'secrets.private.json')
  const secrets = await readFile(protectedFile)
  failure('profile', a, protectedFile)
  assert.deepEqual(await readFile(protectedFile), secrets)
})

test('renew preserves the card and revoke updates the public invitation', async t => {
  const root = await workspace(t)
  const dir = join(root, 'site')
  init(dir, 31500)
  const original = await json(invitation(dir))

  success('renew', dir, '--share')
  const renewed = await json(invitation(dir))
  assert.deepEqual(renewed.card, original.card)
  assert.ok(renewed.revision > original.revision)
  assert.equal(renewed.share, true)
  assert.deepEqual((await readBook(dir)).self, renewed)

  success('revoke', dir)
  const revoked = await json(invitation(dir))
  assert.equal(revoked.status, 'revoked')
  assert.ok(revoked.revision > renewed.revision)
  assert.deepEqual((await readBook(dir)).self, revoked)
})

test('rotation creates a separate identity and preserves the old database', async t => {
  const root = await workspace(t)
  const dir = join(root, 'site')
  init(dir, 31600)
  const original = (await readBook(dir)).self
  const database = join(dir, 'board.sqlite')
  const oldData = await readFile(database).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })

  success('rotate', dir, '--share')
  const rotated = await readBook(`${dir}-rotated`)
  assert.notEqual(rotated.self.card.origin, original.card.origin)
  assert.equal(rotated.self.previous, original.card.origin)
  assert.equal(rotated.self.share, true)
  assert.ok(rotated.self.rotation)
  assert.deepEqual(await json(invitation(`${dir}-rotated`)), rotated.self)
  assert.equal((await readBook(dir)).self.card.origin, original.card.origin)
  if (oldData !== null) assert.deepEqual(await readFile(database), oldData)
})
