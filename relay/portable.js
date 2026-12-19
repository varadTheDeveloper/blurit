import { checkPolicy } from './profile-policy.js'
import { verifyDirectory } from './directory.js'

function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length ||
      keys.some(key => !Object.hasOwn(value, key)))
    throw Error('Unexpected profile fields')
}

function origin(value) {
  if (typeof value !== 'string') throw Error('Invalid origin')
  const url = new URL(value)
  if (url.origin !== value ||
      (url.protocol !== 'https:' &&
       !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
      /(?:^|\.)onion\.*$/i.test(url.hostname))
    throw Error('Unsupported origin')
  return value
}

function unique(values) {
  if (!Array.isArray(values) || !values.length ||
      new Set(values).size !== values.length)
    throw Error('Expected a nonempty list of unique values')
}

export async function verifyProfile(profile) {
  exact(profile, ['trust', 'directory', 'preferred', 'onion', 'static', 'seeds', ...(profile?.policy !== undefined ? ['policy'] : [])])
  const { trust, preferred, seeds } = profile
  if (profile.onion !== false || profile.static !== true ||
      typeof trust?.network !== 'string' || !trust.network.trim())
    throw Error('Invalid network profile')

  if (trust.mode === 'open') {
    exact(trust, ['mode', 'network', 'origins'])
    unique(trust.origins)
  } else {
    exact(trust, ['network', 'keys', 'minimum'])
    unique(trust.keys)
    if (!Number.isSafeInteger(trust.minimum) ||
        trust.minimum < 1)
      throw Error('Invalid directory version')
  }

  const directory = await verifyDirectory(profile.directory, trust)
  const policy=checkPolicy(profile.policy,directory,Date.now())
  const entries = new Set()
  for (const node of directory.nodes) {
    origin(node.url)
    entries.add(origin(node.entry))
  }

  unique(seeds)
  if (seeds.length > 16 || !seeds.includes(preferred) ||
      seeds.some(seed => !entries.has(seed)))
    throw Error('Invalid approved entries')

  return {
    trust, directory, preferred, onion: false, static: true, seeds: [...seeds], ...(policy ? {policy} : {})
  }
}

function start() {
  const byId = id => document.getElementById(id)
  const picker = byId('profile-file')
  const details = byId('profile-details')
  const status = byId('profile-status')
  const connect = byId('profile-connect')
  const board = byId('board-template')
  let selected = null
  let revision = 0

  function reset() {
    selected = null
    connect.disabled = true
    details.hidden = true
    details.replaceChildren()
  }

  function showProfile(network) {
    const { trust, directory, preferred, seeds } = network
    const sites = new Map()

    function add(address, role) {
      if (!sites.has(address)) sites.set(address, new Set())
      sites.get(address).add(role)
    }

    add(preferred, 'Preferred entry')
    for (const seed of seeds)
      if (seed !== preferred) add(seed, 'Alternate entry')
    for (const { url, entry } of directory.nodes) {
      if (!sites.has(entry)) add(entry, 'Entry')
      add(url, 'Publisher')
    }
    for (const address of trust.origins ?? []) add(address, 'Pinned signing key')

    const heading = document.createElement('h2')
    for (const pin of network.policy?.readPins ?? []) add(pin, 'Read-only publisher fingerprint')
    heading.textContent = trust.network
    const mode = document.createElement('p')
    mode.textContent = trust.mode === 'open'
      ? 'Open network · Trust is based on the listed origins.'
      : `Signed network · ${Math.floor(trust.keys.length / 2) + 1} of ${trust.keys.length} signatures required.`
    const list = document.createElement('ul')
    for (const [address, roles] of sites) {
      const item = document.createElement('li')
      const label = document.createElement('small')
      const site = document.createElement('code')
      label.textContent = [...roles].join(' · ')
      site.textContent = address
      item.append(label, site)
      list.append(item)
    }
    details.replaceChildren(heading, mode, list)
    details.hidden = false
  }

  picker.value = ''
  reset()

  picker.addEventListener('change', async () => {
    const current = ++revision
    reset()
    const file = picker.files?.[0]
    status.textContent = ''
    if (!file) return
    if (!file.size || file.size > 1024 * 1024) {
      status.textContent = 'Choose a nonempty public JSON profile under 1 MiB.'
      return
    }

    status.textContent = 'Checking the profile locally…'
    try {
      const network = await verifyProfile(JSON.parse(await file.text()))
      if (current !== revision) return
      showProfile(network)
      selected = network
      connect.disabled = false
      status.textContent = 'Review these sites before connecting.'
    } catch {
      if (current !== revision) return
      reset()
      status.textContent = 'Invalid, expired or unsupported profile. Choose a trusted public profile.'
    } finally {
      if (current === revision && !selected) picker.value = ''
    }
  })

  connect.addEventListener('click', async () => {
    if (!selected || connect.disabled) return
    connect.disabled = true
    picker.disabled = true
    status.textContent = 'Checking the profile before connecting…'

    let network
    try {
      network = await verifyProfile(selected)
    } catch {
      reset()
      picker.disabled = false
      status.textContent = 'The profile is no longer valid. Choose a current profile.'
      return
    }

    selected = null
    globalThis.RB_CONFIG = network
    document.body.replaceChildren(board.content.cloneNode(true))
    try {
      await import('./ui.js')
    } catch {
      const message = document.createElement('p')
      message.setAttribute('role', 'alert')
      message.textContent = 'Unable to start the board. Reload this page to try again.'
      document.body.prepend(message)
    }
  })
}

if (typeof document !== 'undefined') start()
