import { exchange } from './client.js'
import { createNetworkClient } from './network-client.js'
import { createSecret, makeReceipt, parseReceipt } from './author-client.js'
import { refreshNetwork } from './browser-discovery.js'

const $ = id => document.getElementById(id)
const input = $('message')
const feed = $('feed')
const status = $('status')
const receiptInput = $('receipt')
const lifetime = 48 * 60 * 60 * 1000
const reported = new Set()
const receipts = new Map()
const watermarks = new Map()
const failed = new Map()
let network = __NETWORK__
const onion = Boolean(network && (network.onion || /\.onion\.?$/i.test(location.hostname)))
const discovery = Boolean(network?.static && network.trust.mode !== 'open' && !onion)
const allowSwitch = () => !onion && $('switch').checked
let execute = network ? null : exchange
let activeEntry = null
let connected = false, lastRead = 0
let posts = [], offset = 0, more = false, loaded = false
let busy = false, readyAt = 0, revision = 0
let receiptRevision = 0

function sync() {
  const left = Math.max(0, Math.ceil((readyAt - Date.now()) / 1000))
  const locked = busy || left > 0
  $('cooldown').textContent = left ? `${left}s` : busy ? '' : ''
  $('count').textContent = (500-input.value.length)+' left'
  $('publish').disabled = locked || !connected || !input.value.trim() || input.value.length > 500
  $('refresh').disabled = locked
  $('refreshBanner').disabled = locked
  $('prev').disabled = locked || offset === 0
  $('next').disabled = locked || !more
  $('switch').disabled = busy
  $('delete').disabled = locked || !connected || !receiptInput.value.trim()
  $('copy').disabled = !receiptInput.value.trim()
  $('forget').disabled = busy || (!receiptInput.value && !receipts.size)
  $('saved').disabled = busy || !receipts.size
  receiptInput.readOnly = busy
  for (const button of feed.querySelectorAll('button')) {
    button.disabled = locked || !connected || button.dataset.reported === 'true'
  }
}

function switchHint() {
  if (!network) return 'Try again after the cooldown.'
  if (onion) return 'Onion mode stays on this entry. Refresh to try again.'
  return allowSwitch()
    ? 'Refresh to try again with switching allowed.'
    : 'Refresh to retry, or allow another entry first. It can see your connection.'
}

async function request(action, pending, run, success) {
  if (busy || Date.now() < readyAt) return
  busy = true
  readyAt = Date.now() + 15000
  status.textContent = pending
  feed.setAttribute('aria-busy', String(action === 'read'))
  sync()
  try {
    const result = await run()
    success(result)
  } catch {
    connected = false
    if (action === 'post') {
      status.textContent = 'Publication unconfirmed. Refresh before retrying to avoid duplicates.'
    } else if (action === 'delete') {
      status.textContent = 'Deletion unconfirmed. Keep your receipt and refresh before trying again.'
    } else if (action === 'read') {
      status.textContent = `Could not load verified posts. ${switchHint()}`
    } else {
      status.textContent = `Report unconfirmed. ${switchHint()}`
    }
  } finally {
    busy = false
    feed.setAttribute('aria-busy', 'false')
    sync()
  }
}

function relative(ms) {
  const seconds=Math.max(0,Math.floor(ms/1000))
  if(seconds<60) return seconds+'s ago'
  if(seconds<3600) return Math.floor(seconds/60)+'m ago'
  if(seconds<86400) return Math.floor(seconds/3600)+'h ago'
  return Math.floor(seconds/86400)+'d ago'
}

function expired(post, now) {
  return Date.parse(post.created_at) + lifetime <= now ||
    (post.validUntil != null && post.validUntil <= now)
}

function render() {
  const now = Date.now()
  posts = posts.filter(p => !expired(p, now))
  feed.replaceChildren()
  for (const post of posts) {
    const li=document.createElement('li')
    li.className='item'
    const article=document.createElement('div')
    article.className='item-body'
    li.append(article)
    const body = document.createElement('div')
    body.className='item-text'
    body.textContent = post.text
    const row = document.createElement('div')
    row.className = 'item-meta'
    const time = document.createElement('time')
    time.dateTime = post.created_at
    time.textContent = relative(now - Date.parse(post.created_at))
    const report = document.createElement('button')
    report.textContent = reported.has(post.id) ? 'reported' : 'report'
    if(reported.has(post.id)) report.className='reported'
    report.dataset.reported = String(reported.has(post.id))
    report.onclick = () => {
      if (!connected || reported.has(post.id) || expired(post, Date.now())) return
      request('report', 'Sending report…',
        () => execute({ action: 'report', id: post.id }), () => {
          reported.add(post.id)
          status.textContent = 'Report received. Thank you.'
          render()
        })
    }
    row.append(time)
    if (receipts.has(post.id)) {
      const remove = document.createElement('button')
      remove.textContent = 'delete my post'
      remove.onclick = () => {
        showReceipt(post.id)
        receiptInput.focus()
      }
      row.append(' · ',remove)
    }
    row.append(' · ',report)
    article.append(body, row)
    feed.append(li)
  }
  if (loaded && !posts.length) {
    const empty = document.createElement('li')
    empty.className = 'empty'
    empty.textContent = offset ? 'no more posts.' : 'no posts yet. be first.'
    feed.append(empty)
  }
  $('paging').hidden = !more && offset===0
  $('page').textContent = `Page ${offset / 10 + 1}`
  sync()
}

async function prepareNetwork() {
  if (!network || (execute && !discovery)) return
  const previous = activeEntry
  let candidate = network
  if (discovery) {
    status.textContent = 'Checking the signed directory…'
    candidate = await refreshNetwork(
      { ...network, preferred: previous ?? network.preferred },
      { allowSwitch: allowSwitch() }
    )
  }
  const preferred = previous ?? network.preferred ?? candidate.preferred
  const available = candidate.directory.nodes.some(n => n.entry === preferred)
  if (preferred && !available && !allowSwitch()) {
    throw Error('Entry change needs permission')
  }
  const client = await createNetworkClient({
    ...candidate,
    trust: network.trust,
    preferred: available ? preferred : candidate.preferred,
    onion,
    allowSwitch,
    watermarks,
    failed,
    send: onion
      ? (action, key) => exchange(action, key, new URL('/ohttp', location.href).href)
      : exchange,
    onChange: ({ entry, switched }) => {
      const changed = switched || (activeEntry && activeEntry !== entry)
      activeEntry = entry
      $('route').textContent = onion ? 'Onion mode · this entry only' :
        (changed ? 'Switched to ' : 'Entry ') + new URL(entry).host
    }
  })
  network = { ...candidate, trust: network.trust, preferred: activeEntry }
  execute = client
}

function read(target) {
  request('read', 'Loading posts…', async () => {
    connected = false
    await prepareNetwork()
    status.textContent = 'Loading posts…'
    return execute({ action: 'read', offset: target })
  }, result => {
    connected = true
    lastRead = Date.now()
    posts = result.posts.slice(0, 10)
    more = result.more
    offset = target
    loaded = true
    status.textContent = ''
    $('refreshBanner').classList.remove('visible')
    render()
  })
}

function showReceipt(id = '') {
  const saved = $('saved')
  saved.replaceChildren(new Option('Paste a receipt', ''))
  for (const key of [...receipts.keys()].reverse()) {
    saved.add(new Option(`Post ${key.slice(0, 12)}…`, key))
  }
  saved.value = id
  receiptInput.value = receipts.has(id) ? JSON.stringify(receipts.get(id)) : ''
  receiptRevision++
  $('author').open = true
  $('receipt-status').textContent = id
    ? 'Keep this private. Anyone with the receipt can delete this post.'
    : ''
  sync()
}

$('saved').onchange = event => showReceipt(event.target.value)
receiptInput.oninput = () => {
  receiptRevision++
  $('saved').value = ''
  $('receipt-status').textContent = ''
  sync()
}

$('copy').onclick = async () => {
  const current = receiptRevision
  let value
  try {
    value = JSON.stringify(parseReceipt(receiptInput.value))
  } catch {
    $('receipt-status').textContent = 'Enter a complete deletion receipt.'
    return
  }
  try {
    await navigator.clipboard.writeText(value)
    if (current === receiptRevision) {
      $('receipt-status').textContent = 'Copied. Your clipboard may retain this receipt.'
    }
  } catch {
    if (current !== receiptRevision) return
    receiptInput.focus()
    receiptInput.select()
    $('receipt-status').textContent = 'Receipt selected. Use your device’s Copy command.'
  }
}

$('forget').onclick = () => {
  receipts.clear()
  showReceipt()
  $('receipt-status').textContent = 'Receipts cleared from this page.'
  render()
}

$('delete').onclick = () => {
  if (!network || !connected || busy || Date.now() < readyAt) return
  let receipt
  try {
    receipt = parseReceipt(receiptInput.value)
  } catch {
    $('receipt-status').textContent = 'Enter a complete deletion receipt.'
    return
  }
  if (receipt.network !== network.directory.network) {
    $('receipt-status').textContent = 'This receipt belongs to another network.'
    return
  }
  const publisher = network.directory.nodes.find(n => n.origin === receipt.origin)
  if (!publisher || (onion && publisher.entry !== activeEntry)) {
    $('receipt-status').textContent = onion
      ? 'This publisher is unavailable through the current onion entry.'
      : 'The original publisher is absent from the current directory. Refresh to check again.'
    return
  }
  if (Date.now() >= (network.policy?.expires ?? network.directory.expires)) {
    $('receipt-status').textContent = 'Refresh to verify the directory before deleting.'
    return
  }
  request('delete', 'Checking deletion receipt…', () =>
    execute.deletePost(receipt, ({ entry, origin, id }) => {
      const destination = onion ? 'your current onion entry' : entry
      const accepted = window.confirm(
        `Delete post ${id.slice(0, 12)}…?\n\n` +
        `Contact the original publisher ${origin} through ${destination}?\n\n` +
        'The entry can see your connection. The publisher receives your deletion secret. ' +
        'This cannot be undone. Other copies may survive.'
      )
      if (accepted) status.textContent = 'Sending deletion request…'
      return accepted
    }), result => {
      if (result.cancelled) {
        readyAt = 0
        status.textContent = 'Deletion cancelled. No request sent.'
        return
      }
      receipts.delete(receipt.id)
      posts = posts.filter(p => p.id !== receipt.id)
      showReceipt()
      $('receipt-status').textContent = 'Deletion confirmed by the original publisher.'
      $('refreshBanner').classList.remove('visible')
      status.textContent = 'Post deleted. Copies elsewhere may survive.'
      render()
    })
}

input.oninput = () => {
  revision++
  sync()
}

$('composer').onsubmit = event => {
  event.preventDefault()
  const text = input.value
  const submitted = revision
  if (!connected || !text.trim() || text.length > 500) return
  if (/(https?:\/\/|www\.)\S+/i.test(text)) {
    status.textContent = 'Please remove links before publishing.'
    return
  }
  request('post', 'Publishing…', async () => {
    if (!network) {
      await execute({ action: 'post', text })
      return null
    }
    const { secret, deleteHash } = await createSecret()
    const result = await execute({ action: 'post', text, deleteHash })
    return makeReceipt(result, secret)
  }, receipt => {
    if (revision === submitted) input.value = ''
    $('refreshBanner').classList.add('visible')
    if (receipt) {
      receipts.set(receipt.id, receipt)
      showReceipt(receipt.id)
    }
    status.textContent = receipt
      ? 'Published. Copy the receipt if you want to delete this post later.'
      : 'Published. Refresh manually to see your post.'
  })
}

$('refresh').onclick = () => read(0)
$('prev').onclick = () => read(Math.max(0, offset - 10))
$('next').onclick = () => read(offset + 10)
$('switch').onchange = () => {
  status.textContent = allowSwitch()
    ? 'Switching allowed for reads and discovery. Refresh to connect.'
    : 'Switching off. Reads will stay on the selected entry.'
}

function maintain() {
  const now = Date.now()
  if (network && loaded && (now >= (network.policy?.expires ?? network.directory.expires) || now - lastRead >= 120000)) {
    posts = []
    loaded = false
    if (now >= (network.policy?.expires ?? network.directory.expires)) connected = false
    render()
    if (!busy) status.textContent = 'This copy is out of date. Refresh to check for removals.'
    return
  }
  if (posts.some(p => expired(p, now))) {
    if (!busy) status.textContent = 'Some entries expired. Refresh to get current copies.'
    return render()
  }
  feed.querySelectorAll('time').forEach(time => {
    time.textContent = relative(now - Date.parse(time.dateTime))
  })
}

setInterval(sync, 250)
setInterval(maintain, 10000)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    maintain()
    sync()
  }
})
window.addEventListener('pagehide', () => {
  receipts.clear()
  receiptInput.value = ''
  receiptRevision++
  $('saved').replaceChildren(new Option('Paste a receipt', ''))
  $('receipt-status').textContent = ''
  $('author').open = false
  render()
})

function boot() {
  receiptInput.value = ''
  $('author').hidden = !network
  $('connection').hidden = !network
  if (network) {
    $('switch-option').hidden = onion
    const demo = location.hostname === '127.0.0.1' &&
      network.directory?.nodes?.every(n => n.entry.startsWith('http://127.0.0.1:'))
    $('switch').checked = Boolean(!onion && !network.policy && demo && location.hash !== '#single')
    $('route').textContent = onion ? 'Onion mode · this entry only' : 'Verifying directory…'
  }
  read(0)
}

$('refreshBanner').onclick = () => read(0)
$('toTop').onclick = () => window.scrollTo({top:0,behavior:'smooth'})
window.addEventListener('scroll',()=>$('toTop').classList.toggle('visible',window.scrollY>500))
input.addEventListener('keydown',e=>{
  if(e.key==='Enter' && (e.ctrlKey || e.metaKey)){
    e.preventDefault()
    if(!$('publish').disabled) $('composer').requestSubmit()
  }
})
for(const b of document.querySelectorAll('[data-info]')) {
  b.setAttribute('aria-controls',b.dataset.info)
  b.setAttribute('aria-expanded','false')
  b.onclick=()=>{
    const panel=$(b.dataset.info)
    panel.hidden=!panel.hidden
    b.setAttribute('aria-expanded',String(!panel.hidden))
  }
}
boot()
