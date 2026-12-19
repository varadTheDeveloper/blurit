import { checkPolicy, selectedPosts } from './profile-policy.js'
import { verifyDirectory } from './directory.js'
import { exchange } from './client.js'
import { verifyProof } from './proof.js'
import { deletionRoute, isHex64 } from './author-client.js'

const COOLDOWN = 60_000

function randomIndex(length) {
  const limit = Math.floor(0x100000000 / length) * length
  const values = new Uint32Array(1)
  do {
    globalThis.crypto.getRandomValues(values)
  } while (values[0] >= limit)
  return values[0] % length
}

async function validateRead(result, doc, now, watermarks, policy, readPeers) {
  if (!result || result.version !== doc.version || !Array.isArray(result.posts) ||
      result.posts.length > 10 || typeof result.more !== 'boolean') {
    throw Error('Invalid read response')
  }
  const approved = new Set(doc.nodes.map(n => n.origin))
  // Only the configured publisher can delegate additional read origins inside
  // the authenticated OHTTP response. Never add routes or change write targets.
  if (readPeers && doc.v === 3 && !policy && result.readOrigins !== undefined) {
    const extra = result.readOrigins
    if (!Array.isArray(extra) || extra.length + approved.size > 16 ||
        extra.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id))) {
      throw Error('Invalid read origins')
    }
    for (const id of extra) approved.add(id)
  }
  const posts = await Promise.all(
    (await selectedPosts(result.posts, approved, policy)).map(item => verifyProof(item, doc.network, approved, now))
  )
  const batch = new Map()
  for (const p of posts) {
    if ((watermarks.get(p.origin) ?? 0) > p.revision ||
        (batch.has(p.origin) && batch.get(p.origin) !== p.revision)) {
      throw Error('Stale or inconsistent origin')
    }
    batch.set(p.origin, p.revision)
  }
  if (new Set(posts.map(p => p.id)).size !== posts.length) {
    throw Error('Duplicate post')
  }
  for (const [key, seq] of batch) watermarks.set(key, seq)
  return { posts, more: result.more, version: doc.version }
}

export async function createNetworkClient({
  directory, trust, preferred, seeds, policy, send = exchange, clock = Date.now,
  onChange = () => {}, onion = false, requireRead = true,
  allowSwitch = () => false, watermarks = new Map(), failed = new Map(), readPeers = false
}) {
  const doc = await verifyDirectory(structuredClone(directory), trust, clock())
  const { nodes, network, version } = doc
  policy = checkPolicy(policy,doc,clock())
  const expires = policy?.expires ?? doc.expires
  let current = -1
  let ready = false
  let needsRead = false
  let busy = false

  function checkTime() {
    const now = clock()
    if (!Number.isSafeInteger(now) || now < doc.issued || now >= expires) {
      throw Error('Directory outside validity period')
    }
    return now
  }

  function select(index) {
    if (index === current) return
    const switched = current !== -1
    current = index
    ready = false
    onChange({ entry: nodes[index].entry, switched })
  }

  function nextEntry(now) {
    if (onion || !allowSwitch()) return -1
    for (let step = 1; step < nodes.length; step++) {
      const index = (current + step) % nodes.length
      if (seeds && !seeds.includes(nodes[index].entry)) continue
      if ((failed.get(nodes[index].entry) ?? -Infinity) <= now) return index
    }
    return -1
  }

  function checkReady() {
    if (needsRead || (requireRead && !ready)) {
      throw Error('Successful explicit read required')
    }
  }

  function checkAck(result) {
    if (result?.ok !== true || result.version !== version) {
      throw Error('Invalid write response')
    }
  }

  checkTime()
  const match = nodes.findIndex(node => node.entry === preferred)
  if ((onion || preferred != null) && match < 0) throw Error('Matching entry required')
  select(match >= 0 ? match : randomIndex(nodes.length))

  async function request(action) {
    if (busy) throw Error('Request already in progress')
    busy = true
    try {
      const read = action?.action === 'read'
      const post = action?.action === 'post'
      if (!read && !post && action?.action !== 'report') {
        throw Error('Unsupported action')
      }
      if (read && (!Number.isSafeInteger(action.offset) || action.offset < 0)) {
        throw Error('Invalid offset')
      }
      const body = { action: action.action, network, version }
      if (read) body.offset = action.offset
      else if (post) {
        body.text = action.text
        if (action.deleteHash !== undefined) {
          if (!isHex64(action.deleteHash)) throw Error('Invalid deletion hash')
          body.deleteHash = action.deleteHash
        }
      } else body.id = action.id

      const now = checkTime()
      if (!read) checkReady()
      if (read && !onion && allowSwitch() &&
          (needsRead || failed.get(nodes[current].entry) > now)) {
        const next = nextEntry(now)
        if (next >= 0) select(next)
        else if (failed.get(nodes[current].entry) > now) {
          throw Error('Entries cooling down')
        }
      }

      for (let attempt = 0; ; attempt++) {
        checkTime()
        const node = nodes[current]
        try {
          const result = await send({ ...body }, node.config, node.entry + '/ohttp')
          const received = checkTime()
          if (read) {
            const page = await validateRead(result, doc, received, watermarks, policy, readPeers === true && !onion)
            checkTime()
            ready = true
            needsRead = false
            failed.delete(node.entry)
            return page
          }
          checkAck(result)
          if (post && body.deleteHash !== undefined) {
            if (!isHex64(result.id)) throw Error('Invalid post ID')
            return { ok: true, id: result.id, version, origin: node.origin, network }
          }
          return { ok: true, version }
        } catch (error) {
          ready = false
          if (!read) needsRead = true
          failed.set(node.entry, checkTime() + COOLDOWN)
          if (!read || onion || attempt !== 0) throw error
          const next = nextEntry(checkTime())
          if (next < 0) throw error
          select(next)
        }
      }
    } finally {
      busy = false
    }
  }

  request.deletePost = async (receipt, consent) => {
    if (busy) throw Error('Request already in progress')
    busy = true
    try {
      checkTime()
      checkReady()
      const { node, action } = deletionRoute(
        receipt, doc, onion ? nodes[current].entry : null
      )
      if (typeof consent !== 'function' ||
          await consent({ entry: node.entry, origin: node.origin, id: action.id }) !== true) {
        return { ok: false, cancelled: true }
      }
      checkTime()
      try {
        const result = await send(
          { ...action, network, version }, node.config, node.entry + '/ohttp'
        )
        checkTime()
        checkAck(result)
        return { ok: true, version }
      } catch (error) {
        ready = false
        needsRead = true
        throw error
      }
    } finally {
      busy = false
    }
  }

  return request
}
