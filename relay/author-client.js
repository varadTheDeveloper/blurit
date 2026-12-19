const hex64 = /^[0-9a-f]{64}$/
const originKey = /^[A-Za-z0-9_-]{43}$/

function hex(bytes) {
  return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
}

export function isHex64(value) {
  return typeof value === 'string' && hex64.test(value)
}

export async function createSecret() {
  const secret = hex(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  return { secret, deleteHash: hex(new Uint8Array(digest)) }
}

export function parseReceipt(value) {
  if (typeof value === 'string') {
    if (value.length > 2048) throw Error('Invalid receipt')
    try {
      value = JSON.parse(value)
    } catch {
      throw Error('Invalid receipt')
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 4 ||
      !['id', 'secret', 'origin', 'network'].every(k => Object.hasOwn(value, k))) {
    throw Error('Invalid receipt')
  }
  const { id, secret, origin, network } = value
  if (!isHex64(id) || !isHex64(secret) ||
      typeof origin !== 'string' || !originKey.test(origin) ||
      typeof network !== 'string' || !network.length || network.length > 256 ||
      /[\u0000-\u0020\u007f]/.test(network)) {
    throw Error('Invalid receipt')
  }
  return { id, secret, origin, network }
}

export function makeReceipt(result, secret) {
  if (result?.ok !== true) throw Error('Publication unconfirmed')
  return parseReceipt({
    id: result.id,
    secret,
    origin: result.origin,
    network: result.network
  })
}

export function deletionRoute(value, directory, onionEntry = null) {
  const receipt = parseReceipt(value)
  if (receipt.network !== directory.network) throw Error('Wrong network')
  const node = directory.nodes.find(n => n.origin === receipt.origin)
  if (!node) throw Error('Publisher unavailable')
  if (onionEntry !== null && node.entry !== onionEntry) {
    throw Error('Publisher unavailable in onion mode')
  }
  return {
    node,
    action: { action: 'delete', id: receipt.id, secret: receipt.secret }
  }
}
