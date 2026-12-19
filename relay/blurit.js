import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { initSite, changeIdentity } from './enrollment.js'
import { readBook, updateBook, refreshBook } from './book-io.js'
import { observe, decide, followed } from './peer-book.js'
import { confirmPeer, pollPeers } from './exchange.js'
import { siteProfile } from './site-profile.js'

const help = `Blurit 0.5.0 — anonymous text board

Usage: node blurit.js COMMAND DIR [arguments]

  init DIR NETWORK URL ENTRY [--share]  Create a new site
  import DIR FILE...                    Review local invitations offline
  list DIR                              Show identities and peer decisions
  follow DIR ORIGIN                     Confirm endpoint and follow peer
  unfollow DIR ORIGIN                   Return peer to candidate
  ignore DIR ORIGIN                     Ignore invitation
  mute DIR ORIGIN                       Mute peer
  block DIR ORIGIN                      Block peer
  unblock DIR ORIGIN                    Return blocked peer to candidate
  poll DIR                              Check followed peers
  renew DIR [--share]                   Renew own invitation
  revoke DIR                            Revoke own invitation
  rotate DIR [--share]                  Create a new identity in DIR-rotated
  run DIR                               Start publisher and gateway
  dashboard DIR                         Start operator dashboard
  profile DIR FILE                      Export a new portable profile

ORIGIN is the full signing key shown by list.
--share permits public redistribution of your invitation.
Imports and polling never approve new peers automatically.
Verify fingerprints independently before following a peer.`

const decisions = new Set([
  'follow', 'unfollow', 'ignore', 'mute', 'block', 'unblock'
])

const commands = new Set([
  'init', 'import', 'list', 'poll', 'renew', 'revoke', 'rotate',
  'run', 'dashboard', 'profile', ...decisions
])

function usage() {
  console.error(help)
  process.exitCode = 2
}

function fingerprint(origin) {
  return createHash('sha256')
    .update(Buffer.from(origin, 'base64url'))
    .digest('hex')
    .match(/.{4}/g)
    .join(':')
}

function display(invite, mode, now = Date.now()) {
  const { card, revision, expires, status, share } = invite
  const state = status === 'revoked' ? 'revoked'
    : expires <= now ? 'expired' : 'active'
  console.log(`${mode} · ${state} · revision ${revision} · ${share ? 'shared' : 'private'}`)
  console.log(`  Origin: ${card.origin}`)
  console.log(`  SHA256: ${fingerprint(card.origin)}`)
  console.log(`  Publisher: ${card.url}`)
  console.log(`  Entry: ${card.entry}`)
  console.log(`  Expires: ${new Date(expires).toISOString()}`)
}

function list(book) {
  const now = Date.now()
  console.log(`Network: ${book.network} (${book.local ? 'local' : 'HTTPS'})`)
  display(book.self, 'self', now)
  console.log(`Peers: ${book.peers.length} · Following: ${followed(book, now).length}`)
  for (const { invite, mode, checked, ok } of book.peers) {
    display(invite, mode, now)
    console.log(checked
      ? `  Last check: ${new Date(checked).toISOString()} (${ok ? 'OK' : 'failed'})`
      : '  Last check: never')
  }
}

async function importFiles(dir, files) {
  const invitations = []
  for (const file of files) {
    invitations.push(JSON.parse(await readFile(file, 'utf8')))
  }

  const book = await updateBook(dir, async book => {
    for (const invite of invitations) {
      book = await observe(book, invite, { source: 'manual' })
    }
    return book
  })

  console.log(`Reviewed ${invitations.length} invitation(s). No new follows granted.`)
  list(book)
}

async function changePeer(dir, origin, action) {
  const book = await updateBook(dir, async book => {
    const row = book.peers.find(peer => peer.invite.card.origin === origin)
    if (!row) throw Error('Unknown peer')

    if (action === 'follow') {
      if (row.mode === 'block' || row.mode === 'revoked')
        throw Error('Peer unavailable')

      const confirmed = await confirmPeer(book, origin)
      if (confirmed.card.origin !== origin ||
          confirmed.status !== 'active' ||
          confirmed.expires <= Date.now() ||
          confirmed.revision < row.invite.revision)
        throw Error('Peer confirmation failed')

      if (confirmed.revision > row.invite.revision) {
        book = await observe(book, confirmed, { source: 'manual' })
      } else if (confirmed.sig !== row.invite.sig) {
        throw Error('Conflicting invitation')
      }
    }

    return decide(book, origin, action === 'unfollow' ? 'candidate' : action)
  })

  const row = book.peers.find(peer => peer.invite.card.origin === origin)
  if (row) display(row.invite, row.mode)
  else console.log('Peer decision saved.')
}

async function exportProfile(dir, file) {
  const book = await readBook(dir)
  const profile = await siteProfile(book)
  await writeFile(file, JSON.stringify(profile, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600
  })
  console.log(`Portable profile created with ${profile.seeds.length} approved site(s).`)
}

async function dashboard(dir) {
  const script = fileURLToPath(new URL('./dashboard.js', import.meta.url))
  const child = spawn(process.execPath, [script, dir], { stdio: 'inherit' })
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => resolve(code ?? 1))
  })
}

async function main(args) {
  if (!args.length || (args.length === 1 && ['help', '--help', '-h'].includes(args[0]))) {
    console.log(help)
    return
  }

  const [command, dir, ...rest] = args
  if (!commands.has(command) || !dir || dir.startsWith('--')) return usage()

  const share = ['init', 'renew', 'rotate'].includes(command) &&
    rest.at(-1) === '--share'
  if (share) rest.pop()

  if (rest.some(value => !value || value.startsWith('--'))) return usage()

  if (command === 'import') {
    if (!rest.length) return usage()
    return importFiles(dir, rest)
  }

  const count = command === 'init' ? 3
    : decisions.has(command) || command === 'profile' ? 1 : 0
  if (rest.length !== count) return usage()

  if (decisions.has(command)) return changePeer(dir, rest[0], command)

  switch (command) {
    case 'init': {
      const book = await initSite(dir, ...rest, share)
      console.log('Site created. Public invitation saved in invitation.json.')
      display(book.self, 'self')
      break
    }
    case 'list':
      list(await readBook(dir))
      break
    case 'poll': {
      const book = await refreshBook(dir, book => pollPeers(book))
      console.log('Poll complete. No new follows granted.')
      list(book)
      break
    }
    case 'renew':
    case 'revoke':
    case 'rotate': {
      const book = await changeIdentity(dir, command, share)
      if (command === 'rotate') {
        console.log('New identity created in DIR-rotated. Original database retained in DIR.')
      } else {
        console.log(command === 'renew' ? 'Invitation renewed.' : 'Invitation revoked.')
      }
      display(book.self, 'self')
      break
    }
    case 'profile':
      await exportProfile(dir, rest[0])
      break
    case 'run': {
      const { runSite } = await import('./supervisor.js')
      await runSite(dir)
      break
    }
    case 'dashboard':
      await dashboard(dir)
      break
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  const messages = {
    EEXIST: 'File or directory already exists, or the peer book is locked.',
    ENOENT: 'Required file or site directory not found.',
    EACCES: 'Access denied. Check file permissions.',
    EPERM: 'Operation denied. Check file permissions.',
    EBUSY: 'Resource busy. Retry when the current operation finishes.',
    ENOSPC: 'Insufficient disk space.'
  }
  const hints = {
    init: 'Check the network, site addresses and new directory.',
    import: 'Check invitation files, signatures, network and revisions.',
    follow: 'Check the origin, block state, invitation and peer endpoint.',
    profile: 'Check the peer book, directory limits and output filename.',
    poll: 'Check the peer book and followed endpoints.',
    rotate: 'Check the current identity and destination directory.',
    run: 'Check site configuration and available ports.',
    dashboard: 'Check the site directory and dashboard configuration.'
  }
  const command = process.argv[2]
  const message = Object.hasOwn(messages, error?.code)
    ? messages[error.code]
    : Object.hasOwn(hints, command)
      ? hints[command]
      : 'Check the site directory, peer origin and permitted operation.'
  console.error(`Blurit failed. ${message}`)
  process.exitCode = 1
}
