import { discover, directoryPayload, verifyDirectory } from './directory.js'

const memory = new Map()
const pending = new Map()
const onion = host => /(?:^|\.)onion\.*$/i.test(host)

function checkContext(network) {
  if (network.onion !== false || onion(globalThis.location?.hostname ?? ''))
    throw Error('Static discovery disabled in onion mode')
}

function checkAddresses(directory) {
  for (const { url, entry } of directory.nodes) {
    if (onion(new URL(url).hostname) || onion(new URL(entry).hostname))
      throw Error('Onion addresses are unsupported')
  }
}

function cacheKey(trust) {
  return 'blurit:directory:v2:' +
    JSON.stringify([trust.network, [...trust.keys].sort(), trust.minimum])
}

// An expired signed document still establishes a rollback floor.
async function verifyPrior(doc, trust) {
  const now = Date.now()
  const time = Number.isSafeInteger(doc?.expires)
    ? Math.min(now, doc.expires - 1)
    : now
  return verifyDirectory(doc, trust, time)
}

function newest(a, b) {
  if (!b) return a
  if (a.version === b.version) {
    const decoder = new TextDecoder()
    if (decoder.decode(directoryPayload(a)) !== decoder.decode(directoryPayload(b)))
      throw Error('Conflicting signed directory payloads')
  }
  return b.version > a.version ? b : a
}

async function cached(key, trust, current) {
  let doc
  try {
    const raw = globalThis.localStorage?.getItem(key)
    if (raw && raw.length <= 65536)
      doc = await verifyPrior(JSON.parse(raw), trust)
  } catch {
    // Storage may be disabled, corrupt or contain an untrusted document.
  }
  return newest(newest(current, memory.get(key)), doc)
}

function persist(key, directory) {
  memory.set(key, directory)
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(directory))
  } catch {
    // Retain the verified floor in memory when storage is unavailable.
  }
}

async function serialized(key, task) {
  const previous = pending.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(task)
  pending.set(key, next)
  try {
    return await next
  } finally {
    if (pending.get(key) === next) pending.delete(key)
  }
}

export async function refreshNetwork(network, options = {}) {
  if (network?.static !== true) return network
  checkContext(network)

  const trust = structuredClone(network.trust)
  const pinned = await verifyPrior(network.directory, trust)
  checkAddresses(pinned)
  const { preferred } = network
  const seeds = network.seeds
  const entries = new Set(pinned.nodes.map(n => n.entry))
  if (!Array.isArray(seeds) || !seeds.length || seeds.length > 16 ||
      new Set(seeds).size !== seeds.length || !seeds.includes(preferred) ||
      Array.from(seeds).some(seed => !entries.has(seed)))
    throw Error('Invalid approved entry origins')

  const approved = [preferred, ...seeds.filter(seed => seed !== preferred)]
  const allowSwitch = options.allowSwitch === true
  const fetcher = options.fetcher ?? globalThis.fetch
  const key = cacheKey(trust)

  return serialized(key, async () => {
    const current = await cached(key, trust, pinned)
    checkAddresses(current)
    persist(key, current)

    const active = new Set(current.nodes.map(n => n.entry))
    const candidates = (allowSwitch ? approved : [preferred]).filter(s => active.has(s))
    const endpoints = new Set(candidates.map(s => `${s}/relay/v2/directory`))
    const directory = await discover({
      current, trust, seeds: candidates,
      fetcher: async (url, init) => {
        checkContext(network)
        if (!endpoints.has(url)) throw Error('Unapproved directory endpoint')
        const response = await fetcher(url, {
          ...init,
          method: 'GET',
          credentials: 'omit',
          redirect: 'error',
          referrer: '',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          mode: 'cors'
        })
        if (response.redirected || (response.url && response.url !== url))
          throw Error('Unexpected directory response origin')
        return response
      }
    })

    const commit = async () => {
      const best = await cached(key, trust, directory)
      checkContext(network)
      checkAddresses(best)
      persist(key, best)
      if (Date.now() >= best.expires) throw Error('Expired directory')

      const available = new Set(best.nodes.map(n => n.entry))
      const remaining = approved.filter(seed => available.has(seed))
      if (!remaining.length || (!allowSwitch && !available.has(preferred)))
        throw Error('Approved entry unavailable')
      return {
        trust, directory: best, preferred: remaining[0],
        onion: false, static: true, seeds: remaining
      }
    }

    const locks = globalThis.navigator?.locks
    return locks ? locks.request(key, commit) : commit()
  })
}
