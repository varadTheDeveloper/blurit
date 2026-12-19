export function checkPolicy(policy,doc,now) {
  if (policy === undefined) return undefined
  const { expires, readPins } = policy ?? {}
  if (doc.v !== 3 || !Number.isSafeInteger(expires) || expires <= now ||
      Object.keys(policy).length !== 2 || !Array.isArray(readPins) ||
      readPins.length + doc.nodes.length > 16 ||
      readPins.some(v => typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) ||
      new Set(readPins).size !== readPins.length)
    throw Error('Invalid or expired site profile')
  return {expires,readPins:[...readPins]}
}

// Visiting another entry can return a different set of origins. Keep only
// locally pinned publishers, then verify every remaining post as usual.
export async function selectedPosts(items,approved,policy) {
  if (!policy) return items
  const kept=[]
  for (const item of items) {
    const key=item?.event?.origin
    if (typeof key!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(key))
      throw Error('Invalid publisher')
    if (!approved.has(key) && policy.readPins.length) {
      const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key))
      const pin=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
      if(policy.readPins.includes(pin)) approved.add(key)
    }
    if(approved.has(key)) kept.push(item)
  }
  return kept
}
