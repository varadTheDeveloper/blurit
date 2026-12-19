import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { createNetworkClient } from '../network-client.js'

const statusOnly = process.argv.includes('--status')
const directoryPath = '/var/lib/blurit-entry/directory.json'
const trustPath = '/etc/blurit/entry/trust.json'
const envPath = '/etc/blurit/publisher.env'
const peerUrl = 'http://127.0.0.1:8787/relay/v3/status'

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function httpsReady(url) {
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000)
    })
    await response.body?.cancel()
    return response.status === 200
  } catch {
    return false
  }
}

async function waitForHttps(entry, publisher) {
  const attempts = statusOnly ? 1 : 18

  for (let i = 0; i < attempts; i++) {
    const [siteReady, publisherReady] = await Promise.all([
      httpsReady(entry),
      httpsReady(publisher + '/relay/v2/directory')
    ])

    if (siteReady && publisherReady) return true

    if (i === 0 && !statusOnly) {
      console.log('Waiting for both secure connections to become ready.')
      console.log('New HTTPS certificates can take a few minutes.')
    }

    if (i + 1 < attempts) await sleep(10_000)
  }

  return false
}

async function readBoard(request) {
  const attempts = statusOnly ? 1 : 3

  for (let i = 0; i < attempts; i++) {
    try {
      const result = await request({ action: 'read', offset: 0 })
      return result.posts.length
    } catch {
      if (i + 1 < attempts) {
        console.log('Waiting 15 seconds before trying the encrypted read again.')
        await sleep(15_000)
      }
    }
  }

  return null
}

async function peerStatus(timeout) {
  try {
    const response = await fetch(peerUrl, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeout)
    })

    if (!response.ok) {
      await response.body?.cancel()
      return null
    }

    const data = await response.json()
    if (typeof data?.connected !== 'boolean' ||
        !Number.isSafeInteger(data.peers) || data.peers < 0 ||
        typeof data.state !== 'string') {
      return null
    }

    return data
  } catch {
    return null
  }
}

async function waitForPeers() {
  const deadline = performance.now() + 150_000
  let announced = false
  let last = null

  while (performance.now() < deadline) {
    const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
    const result = await peerStatus(Math.min(5000, remaining))

    if (result) last = result
    if (result?.connected && result.synced) {
      console.log(`Peer connection accepted and remote feed verified. Connected peers: ${result.peers}.`)
      return true
    }

    if (statusOnly) break

    if (!announced) {
      console.log('Site online. Waiting up to 150 seconds for the automatic connection check.')
      announced = true
    }

    const delay = Math.min(5000, deadline - performance.now())
    if (delay <= 0) break
    await sleep(delay)
  }

  console.error(last?.connected ? 'Site online. Waiting for a verified feed from the other publisher.' : 'Site online. Peer connection pending.')
  if (last) {
    console.error(`Connected peers: ${last.peers}.`)
    console.error('Check both publisher DNS records, HTTPS, IPv4 routing and available peer slots.')
  } else {
    console.error('The local peer service did not provide a valid status.')
  }
  return false
}

async function main() {
  let entry, publisher, request, linking, accepting

  try {
    const [directory, trust, env] = await Promise.all([
      readJson(directoryPath),
      readJson(trustPath),
      readFile(envPath, 'utf8')
    ])

    if (!Array.isArray(directory.nodes) || directory.nodes.length !== 1) {
      throw Error()
    }

    const node = directory.nodes[0]
    const preferred = node.entry
    const origin = new URL(preferred)

    if (origin.protocol !== 'https:' || origin.origin !== preferred ||
        node.url !== `https://publisher.${origin.hostname}`) {
      throw Error()
    }

    entry = preferred
    publisher = node.url
    linking = /^LINK_SEED=/m.test(env)
    accepting = /^LINK_ACCEPT=1\r?$/m.test(env)
    request = await createNetworkClient({
      directory,
      trust,
      preferred,
      readPeers: linking || accepting
    })
  } catch {
    console.error('Site check failed. The installation settings could not be verified.')
    console.error('Check the directory, trust settings and server clock.')
    return false
  }

  console.log('Checking secure connections to the site and publisher.')

  if (!await waitForHttps(entry, publisher)) {
    console.error('Site not ready. A secure connection could not be confirmed.')
    console.error('Check that both DNS names point to this server and ports 80 and 443 are open.')
    console.error('The HTTPS certificates may still be waiting for approval.')
    return false
  }

  console.log('Secure connections ready. Checking the encrypted board.')

  const count = await readBoard(request)
  if (count === null) {
    console.error('Site reachable, but the encrypted board read failed.')
    console.error('Check that the entry and publisher services are running.')
    console.error('If you just used the board, wait 15 seconds before retrying.')
    return false
  }

  console.log(`Site online. Encrypted board read passed. Posts returned: ${count}.`)

  if (linking) return waitForPeers()

  if (accepting) {
    const result = await peerStatus(5000)
    if (!result) return false
    console.log(`Accepting connections. Connected peers: ${result.peers}.`)
    return result.peers === 0 || result.synced
  }

  console.log('Peer linking is not configured.')
  return true
}

let passed = false

try {
  passed = await main()
} catch {
  console.error('The health check could not finish.')
}

if (!passed) {
  console.error('Try again with sudo ./install.sh --status')
  process.exitCode = 1
}
