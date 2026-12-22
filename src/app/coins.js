// LFOwn — the coins that have launched, and trading them on the curve.

import { available, connect, reconnect, forget, showIcon } from './wallet.js'
import { esc, safeUrl } from './escape.js'
import { explain } from './errors.js'
import { TREASURY } from './treasury.js'
import { tokenUnit, THEMES, EXTRA_QUOTES, ALSO_IN } from '../lib/config.mjs'
import { track } from './track.js'
import { offerWalletApps, isPhone, toggleWalletAppsMenu } from './mobile-wallet.js'
import { mountChat } from './chat.js'
import { thumb, whenNear } from './thumb.js'

const $ = (s) => document.querySelector(s)
const view = $('#view')
const fmt = (n, d = 2) => n.toLocaleString('en-US', { maximumFractionDigits: d })
/**
 * Dollars, to the cent under a dollar and whole above it.
 *
 * Four decimals on a fee of $0.8439 was reporting a precision nobody needs and
 * nobody reads. The one exception is real money that rounds to nothing: showing
 * $0.00 for an amount that exists would be a different kind of wrong.
 */
const usd = (n) => {
  const v = Number(n) || 0
  if (v && Math.abs(v) < 0.005) return '<$0.01'
  return Math.abs(v) < 1 ? '$' + v.toFixed(2) : '$' + fmt(v, 0)
}

/**
 * Figures that have to add up, formatted alike.
 *
 * Rounding each to its own precision put $0.84 and $0.85 underneath a total of $2:
 * the parts were shown to the cent and their sum to the dollar. The precision is
 * taken from the parts, so a column reconciles at whatever scale it is read.
 */
function usdGroup(parts) {
  const cents = parts.some((v) => Math.abs(Number(v) || 0) < 1)
  const round = (v) => (cents ? Math.round((Number(v) || 0) * 100) / 100 : Math.round(Number(v) || 0))
  return { round, show: (v) => (cents ? '$' + round(v).toFixed(2) : '$' + fmt(round(v), 0)) }
}

/**
 * A share that may not exist, for `usdGroup`. One part under a dollar switches the
 * whole group to cents — right for a real $0.40, wrong for a holders' share of exactly
 * nothing on a coin that never shared, which turned $2,198 into $2198.74 on every page
 * the day holders were added to the totals.
 */
const presentShare = (v) => (Number(v) ? [v] : [])
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`

// The theme is handled by the header's own script: there are two toggles now, one
// in the bar and one in the drawer, and binding a single id here would have left
// the drawer's dead.

// ── wallet ───────────────────────────────────────────────────────────────────
let session = null

/**
 * Whatever on the page depends on who is connected: the fee panel, and the balance
 * under the pay-with row. Registered by the view and called when the session really
 * changes — approving in a wallet takes as long as it takes, so nothing here may
 * guess at a delay. Each view clears the list before it registers its own.
 */
const sessionHooks = new Map()
const clearSessionHooks = () => sessionHooks.clear()
// Keyed: the fee panel repaints after every trade, and a list would grow a fresh
// copy of its own hook each time until one click ran it a dozen times.
const onSession = (key, fn) => sessionHooks.set(key, fn)
const sessionChanged = () => {
  for (const fn of sessionHooks.values()) {
    try { fn() } catch (e) { console.error('session hook failed:', e.message) }
  }
}

// ── chat ──
// Each coin's page has the coin's own room, beside its chart.
let chat = null
function openChat(el, room, title, extra = {}) {
  chat?.close()
  chat = mountChat(el, { room, title, getSession: () => session, ensureWallet, ...extra })
  onSession('chat', () => chat?.sessionChanged())
}
function closeChat() {
  chat?.close()
  chat = null
}

const connectBtn = $('#connect')
const menu = $('#wallet-menu')

function chooseWallet(found) {
  if (found.length === 1) return Promise.resolve(found[0])
  const dialog = $('#wallet-picker')
  const list = $('#wallet-list')
  list.innerHTML = ''
  return new Promise((resolve, reject) => {
    for (const w of found) {
      const li = document.createElement('li')
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.innerHTML = `<span class="blank"></span><span>${esc(w.name)}</span>`
      showIcon(btn.firstElementChild, w.icon)
      btn.addEventListener('click', () => { dialog.close(); resolve(w) })
      li.appendChild(btn)
      list.appendChild(li)
    }
    $('#picker-close').onclick = () => dialog.close()
    dialog.addEventListener('close', () => reject(new Error('Wallet choice cancelled.')), { once: true })
    dialog.showModal()
  })
}

async function ensureWallet() {
  if (session) return session
  const found = available()
  if (!found.length) throw new Error('No Solana wallet found in this browser.')
  session = await connect(await chooseWallet(found))
  paintConnect()
  sessionChanged()
  return session
}

function paintConnect() {
  if (session) {
    connectBtn.textContent = short(session.address)
    connectBtn.title = `${session.name} — ${session.address}`
    connectBtn.disabled = false
    return
  }
  menu.hidden = true
  const found = available()
  // On a phone the answer to "no wallet" is the wallet's own app, offered on the page.
  const phoneOffer = !found.length && isPhone()
  connectBtn.textContent = found.length ? 'Connect wallet' : phoneOffer ? 'Open in wallet' : 'No wallet found'
  connectBtn.disabled = !found.length && !phoneOffer
}

connectBtn.addEventListener('click', async () => {
  if (session) { menu.hidden = !menu.hidden; return }
  if (!available().length && isPhone()) {
    toggleWalletAppsMenu(connectBtn, { url: () => location.href, onOpen: () => track('open_in_wallet') })
    return
  }
  connectBtn.textContent = 'Connecting…'
  try { await ensureWallet() } catch (e) { connectBtn.textContent = e.message }
  paintConnect()
})
menu.addEventListener('click', async (e) => {
  const act = e.target.dataset?.act
  if (!act || !session) return
  if (act === 'copy') {
    try { await navigator.clipboard.writeText(session.address); e.target.textContent = 'Copied' } catch { e.target.textContent = 'Copy failed' }
    setTimeout(() => { e.target.textContent = 'Copy address' }, 1200)
    return
  }
  try { await session.disconnect?.() } catch {}
  forget()
  session = null
  menu.hidden = true
  paintConnect()
  sessionChanged()
})
document.addEventListener('click', (e) => { if (!e.target.closest('.wallet-slot')) menu.hidden = true })
window.addEventListener('wallet-standard:register-wallet', () => setTimeout(paintConnect, 0))
// Another account picked in the wallet itself: the page follows it (see wallet.js).
window.addEventListener('lfown:wallet-change', (e) => {
  if (e.detail.session !== session) return
  if (!e.detail.address) session = null
  paintConnect()
  sessionChanged()
})

// ── data ─────────────────────────────────────────────────────────────────────
let cache = null
// True while the Worker is still rebuilding its list: the empty answer it gives then
// is not "nothing launched", and is not kept, so the next look asks again.
let listPending = false
async function launches() {
  if (cache) return cache
  const res = await fetch('/api/launches')
  // A failing Worker answers with an HTML error page; parsing that as JSON threw out of
  // the page and left it on "Loading…" for good (21 Dec 2026).
  if (!res.ok) throw new Error(`the list of coins is unavailable right now (${res.status})`)
  const body = await res.json()
  listPending = Boolean(body.pending)
  const list = body.launches ?? []
  if (!listPending) cache = list
  return list
}

/** The metadata JSON the launch published: image, links, description. Fetched once per coin. */
function metadata(coin) {
  if (!coin.meta) {
    coin.meta = coin.uri
      ? fetch(coin.uri).then((r) => r.json()).catch(() => null) // a dead uri is not worth a broken page
      : Promise.resolve(null)
  }
  return coin.meta
}

/** The image lives in the metadata JSON the launch published, not on chain. */
async function artwork(coin) {
  if (coin.image !== undefined) return coin.image
  coin.image = (await metadata(coin))?.image || null
  return coin.image
}

/**
 * The creator's X and website, as the launch wrote them into the metadata: the site
 * puts the website in `external_url` and X in `extensions.twitter`, other tools at the
 * top level. X may be a full link or a bare handle. Anything that is not http(s), or
 * not a plausible handle, is dropped rather than linked.
 */
/**
 * Sharing a coin. On a phone the system sheet does it all — every app the person has —
 * so it opens directly; elsewhere a small menu offers X and a copied link. The page's
 * own link is what gets shared: the Worker writes a card for it, so it unfurls with the
 * coin's picture and progress wherever it is pasted.
 */
function wireShare(coin) {
  const btn = view.querySelector('#share-btn')
  const menu = view.querySelector('#share-menu')
  if (!btn || !menu) return
  const url = `${location.origin}/coins/${coin.baseMint}`
  const text = `$${coin.symbol ?? ''} — a meme paired with $${coin.quoteSymbol ?? ''} on @LFOWNDOTFUN`
  view.querySelector('#share-x').href = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`
  const open = (on) => { menu.hidden = !on; btn.setAttribute('aria-expanded', String(on)) }

  btn.addEventListener('click', async () => {
    // The native sheet only where it is the whole answer: touch devices.
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ title: `$${coin.symbol} on LFOWN`, text, url }); return } catch { /* dismissed: nothing to do */ return }
    }
    open(menu.hidden)
  })
  view.querySelector('#share-copy').addEventListener('click', async (e) => {
    const label = e.currentTarget.querySelector('span')
    try { await navigator.clipboard.writeText(url); label.textContent = 'Copied' } catch { label.textContent = url }
    setTimeout(() => { label.textContent = 'Copy link'; open(false) }, 1200)
  })
  view.querySelector('#share-x').addEventListener('click', () => open(false))
  document.addEventListener('click', (e) => { if (!e.target.closest('.share')) open(false) })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false) })
}

const ICONS = {
  share: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7"/><path d="M12 3v12"/><path d="M7 8l5-5 5 5"/></svg>',
  link: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
  site: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z"/></svg>',
  tg: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.9 4.3 18.7 19.4c-.2 1-.9 1.3-1.7.8l-4.8-3.5-2.3 2.2c-.3.3-.5.5-1 .5l.3-4.9 8.9-8c.4-.3-.1-.5-.6-.2L6.5 13.2 1.8 11.7c-1-.3-1-1 .2-1.5L20.6 3c.9-.3 1.6.2 1.3 1.3Z"/></svg>',
}

export function socialLinks(meta) {
  if (!meta || typeof meta !== 'object') return []
  const links = []
  const x = String(meta.extensions?.twitter ?? meta.twitter ?? '').trim()
  const handle = x.replace(/^@/, '')
  const xUrl = /^https?:\/\//i.test(x) ? x : /^[A-Za-z0-9_]{1,15}$/.test(handle) ? `https://x.com/${handle}` : ''
  if (safeUrl(xUrl)) links.push({ kind: 'x', label: 'X', href: xUrl })
  const site = String(meta.external_url ?? meta.website ?? meta.extensions?.website ?? '').trim()
  // A website that is only another X link says the same thing twice under a wrong name.
  if (safeUrl(site) && site !== xUrl) links.push({ kind: 'site', label: /^https?:\/\/(www\.)?(x|twitter)\.com\//i.test(site) ? 'Post on X' : 'Website', href: site })
  const tg = String(meta.extensions?.telegram ?? meta.telegram ?? '').trim()
  if (safeUrl(tg)) links.push({ kind: 'tg', label: 'Telegram', href: tg })
  return links
}

// ── list ─────────────────────────────────────────────────────────────────────
/** One card. Artwork and fee figures arrive later and fill themselves in. */
function coinCard(c) {
  const raised = Number(c.quoteReserve) / tokenUnit(c.quoteMint)
  const pct = c.isMigrated
    ? 100
    : c.threshold ? Math.min(100, (raised / c.threshold) * 100) : 0

  const a = document.createElement('a')
  a.className = 'coin'
  a.href = `/coins/${esc(c.baseMint)}`
  a.innerHTML = `
    <div class="top">
      <img alt="" width="42" height="42" decoding="async">
      <div>
        <div class="nm">${esc(c.symbol ?? '—')}</div>
        <div class="pair">${esc(c.name ?? '')} · paired with ${esc(c.quoteSymbol)}</div>
      </div>
    </div>
    <div class="progress"><i style="width:${pct.toFixed(1)}%"></i></div>
    <div class="meta">
      <span>${fmt(raised)} ${esc(c.quoteSymbol)} raised</span>
      <span>${c.isMigrated ? 'graduated' : `${pct.toFixed(0)}% of target`}</span>
    </div>
    <div class="meta earned" data-mint="${esc(c.baseMint)}"></div>`

  // The artwork's metadata and picture only once the card is about to be seen: the list
  // runs to well over a hundred coins.
  whenNear(a, () => artwork(c).then((src) => { if (src) a.querySelector('img').src = safeUrl(thumb(src)) }))
  const earned = feesByMint.get(c.baseMint)
  if (earned) {
    a.querySelector('.earned').innerHTML =
      `<span>${usd(earned.totalUsd)} in fees</span><span>${usd(earned.lfownUsd)} to the DAO</span>`
  }
  return a
}

/** A titled block of cards, or nothing at all when there are none to show. */
/**
 * How each sort key reads a coin. `fees` comes from the report, which lands after
 * the cards do — the list re-sorts itself when it arrives.
 */
const SORTS = {
  new: { label: 'Newest', of: (c) => c.activationPoint ?? 0 },
  fees: { label: 'Fees', of: (c) => feesByMint.get(c.baseMint)?.totalUsd ?? 0 },
  raised: { label: 'Raised', of: (c) => (Number(c.quoteReserve) / tokenUnit(c.quoteMint)) * (c.quoteUsdPrice ?? 0) },
  progress: {
    label: 'Progress',
    of: (c) => (c.isMigrated ? 1 : c.threshold ? Math.min(1, Number(c.quoteReserve) / tokenUnit(c.quoteMint) / c.threshold) : 0),
  },
}

// One set of controls for the whole page, so the state lives here rather than in
// either section. Kept outside the render: the fee report repaints the list, and
// sorting it should not come undone underneath the person who did it.
const listState = { pair: '', key: 'new', desc: true, theme: '' }
/** A meme's thematic is its pair's: listed by hand with its own, or an ownership coin. */
const memeTheme = (c) => EXTRA_QUOTES.find((q) => q.mint === c.quoteMint)?.theme ?? 'ownership'
/** A meme shows under its pair's thematic, and under any that gathers its pair (Spark). */
const memeIn = (c, id) => memeTheme(c) === id || Boolean(ALSO_IN[id]?.includes(c.quoteMint))
// What the headline says the memes are paired with, per tab.
const PAIRED_WITH = { '': 'what you own.', ownership: 'ownership coins.', spark: 'Spark coins.', solana: 'Solana Majors.', dino: 'a dinosaur.', preipo: 'pre-IPO companies.', stocks: 'stocks.' }

/**
 * A dropdown in the site's own clothes.
 *
 * A native `<select>` draws its open list with the operating system — rounded,
 * blue, ticked — and no stylesheet can reach inside it. The closed control looked
 * right and the open one looked like it belonged to another site, so the list is
 * built here instead: same border, same hard shadow, same red hover as the wallet
 * menu it sits under.
 */
function dropdown({ value, options, label, onPick }) {
  const el = document.createElement('div')
  el.className = 'drop'
  const chosen = options.find((o) => o.value === value) ?? options[0]
  el.innerHTML = `
    <button class="drop-btn" type="button" aria-haspopup="listbox" aria-expanded="false" aria-label="${esc(label)}: ${esc(chosen.label)}">
      <span>${esc(chosen.label)}</span><i aria-hidden="true">▾</i>
    </button>
    <ul class="drop-list" role="listbox" hidden>
      ${options.map((o) => `<li><button type="button" role="option" data-value="${esc(o.value)}"
        aria-selected="${String(o.value === value)}">${esc(o.label)}</button></li>`).join('')}
    </ul>`

  const btn = el.querySelector('.drop-btn')
  const list = el.querySelector('.drop-list')
  const open = (on) => { list.hidden = !on; btn.setAttribute('aria-expanded', String(on)) }

  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    // Only one open at a time, or two lists overlap and neither can be read.
    document.querySelectorAll('.drop-list').forEach((other) => { if (other !== list) other.hidden = true })
    open(list.hidden)
  })
  list.addEventListener('click', (e) => {
    const pick = e.target.closest('button[data-value]')
    if (!pick) return
    open(false)
    onPick(pick.dataset.value)
  })
  return el
}
document.addEventListener('click', () => document.querySelectorAll('.drop-list').forEach((l) => { l.hidden = true }))
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.querySelectorAll('.drop-list').forEach((l) => { l.hidden = true })
})

/** The one control bar: what to show, in what order. */
function controls(coins, onChange) {
  const pairs = [...new Set(coins.map((c) => c.quoteSymbol))].sort()
  const bar = document.createElement('div')
  bar.className = 'list-controls'

  bar.appendChild(dropdown({
    value: listState.pair, label: 'Filter by the coin it is paired with',
    options: [{ value: '', label: 'All pairs' }, ...pairs.map((p) => ({ value: p, label: p }))],
    onPick: (v) => { listState.pair = v; onChange() },
  }))

  const sorter = document.createElement('div')
  sorter.className = 'sorter'
  sorter.appendChild(dropdown({
    value: listState.key, label: 'Sort by',
    options: Object.entries(SORTS).map(([value, s]) => ({ value, label: s.label })),
    onPick: (v) => { listState.key = v; onChange() },
  }))
  const dir = document.createElement('button')
  dir.type = 'button'
  dir.className = 'sort-dir'
  dir.setAttribute('aria-label', 'Reverse the order')
  dir.textContent = listState.desc ? '▼' : '▲'
  dir.addEventListener('click', () => { listState.desc = !listState.desc; onChange() })
  sorter.appendChild(dir)
  bar.appendChild(sorter)
  return bar
}

/** A titled block of cards, ordered and filtered by the shared controls. */
function section(parent, title, coins) {
  const of = SORTS[listState.key].of
  const shown = coins
    .filter((c) => !listState.pair || c.quoteSymbol === listState.pair)
    .sort((a, b) => (listState.desc ? of(b) - of(a) : of(a) - of(b)))
  if (!shown.length) return

  const wrap = document.createElement('section')
  wrap.className = 'coin-section'
  wrap.innerHTML = `
    <div class="section-head">
      <h2>${esc(title)} <span class="count">${shown.length}</span></h2>
    </div>
    <div class="grid"></div>`
  const grid = wrap.querySelector('.grid')
  for (const c of shown) grid.appendChild(coinCard(c))
  parent.appendChild(wrap)
}

async function renderList() {
  clearSessionHooks()
  closeChat()
  view.classList.remove('wide')
  document.body.classList.remove('sheet-lock')
  view.innerHTML = `
    <section class="opener">
      <div>
        <p class="eyebrow">Memes on Solana · ${THEMES.map((t) => esc(t.short)).join(' · ')}</p>
        <h1>Launch memes paired with <em id="paired-with">${esc(PAIRED_WITH[listState.theme])}</em></h1>
      </div>
      <div class="side">
        <p>Pick what your meme trades against: an <b>ownership coin</b> with a treasury behind it, a <b>Solana major</b>, a <b>stock</b>, even a fossil. Its creator earns on every trade, so do its holders, and half of every fee goes to the <b>LFOWN DAO</b>.</p>
        <div class="ctas">
          <a class="btn" id="launch-cta" href="/launch">Launch a meme</a>
          <a class="btn ghost" href="/rewards">Holder rewards</a>
        </div>
        <span class="free" id="free-badge" hidden></span>
      </div>
    </section>
    <div class="list-head"><h2>Memes</h2><nav class="theme-tabs" id="theme-tabs" aria-label="Thematics"></nav></div>
    <div id="sections"><p class="skel">Loading…</p></div>`

  // No totals strip on the home page any more (they live on /leaderboard and
  // /rewards), but the report still fills each card's fee line and the Fees sort.
  paintTotals()
  // The free launches, while there are any: the single best reason to launch today.
  fetch('/api/sponsor').then((r) => r.json()).then((st) => {
    const badge = $('#free-badge')
    if (!badge || !st?.enabled) return
    badge.textContent = 'Free launch'
    badge.hidden = false
  }).catch(() => {})

  const box = $('#sections')
  let coins
  try {
    coins = await launches()
  } catch (e) {
    console.error('launches unavailable:', e.message)
    box.innerHTML = '<p class="skel">The coins could not be loaded right now. <a href="/">Try again</a> in a minute.</p>'
    return
  }
  if (!coins.length) {
    box.innerHTML = listPending
      ? '<p class="skel">The list of coins is being rebuilt. <a href="/">Try again</a> in a minute.</p>'
      : '<p class="skel">Nothing launched yet. <a href="/launch">Be the first</a>.</p>'
    return
  }

  // Two different things wearing the same card. One is still being bought on its
  // curve and its bar means something; the other filled its bar days ago and now
  // trades somewhere else entirely. Mixed together, a full bar read as a live coin.
  // Two different things wearing the same card, so they keep their own headings —
  // but one set of controls above both, because filtering to a pair and then having
  // to do it twice is not a filter, it is two.
  // One tab per thematic, after All, even one with no meme yet: that is an invitation. The headline and the launch button
  // follow the tab: "paired with Solana Majors", and a launch that opens on that thematic.
  const tabs = $('#theme-tabs')
  const paintTabs = () => {
    const count = (id) => coins.filter((c) => !id || memeIn(c, id)).length
    tabs.innerHTML = [{ id: '', short: 'All' }, ...THEMES]
      .map((t) => `<button type="button" data-theme="${t.id}" aria-pressed="${String(t.id === listState.theme)}">${esc(t.short)}<span>${count(t.id)}</span></button>`).join('')
    tabs.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      listState.theme = b.dataset.theme
      listState.pair = ''
      paintTabs()
      paintSections()
    }))
    $('#paired-with').textContent = PAIRED_WITH[listState.theme]
    $('#launch-cta').href = listState.theme ? `/launch?theme=${listState.theme}` : '/launch'
  }
  const inTheme = () => coins.filter((c) => !listState.theme || memeIn(c, listState.theme))
  paintSections = () => {
    box.innerHTML = ''
    const shown = inTheme()
    box.appendChild(controls(shown, () => paintSections()))
    section(box, 'Graduated', shown.filter((c) => c.isMigrated))
    section(box, 'On the curve', shown.filter((c) => !c.isMigrated))
    if (!box.querySelector('.coin')) {
      const t = THEMES.find((x) => x.id === listState.theme)
      box.insertAdjacentHTML('beforeend', listState.pair
        ? `<p class="skel">Nothing paired with ${esc(listState.pair)}.</p>`
        : `<p class="skel">No meme paired with ${esc(t?.pairedWith ?? 'these')} yet. <a href="${esc($('#launch-cta').getAttribute('href'))}">Launch the first</a>.</p>`)
    }
  }
  paintTabs()
  paintSections()
}

/**
 * What every coin has generated, and how it split. Shown to everyone: these numbers
 * are on chain, and a launchpad that publishes creators' fees while hiding its own
 * would be picking which truths to tell.
 */
async function paintTotals() {
  const box = $('#totals')
  let report
  try {
    report = await fetch('/api/fees').then((r) => r.json())
  } catch { return }
  if (!report?.totals?.generatedUsd) return

  const { generatedUsd, lfownUsd, creatorUsd, holdersUsd = 0 } = report.totals
  const money = usdGroup([creatorUsd, lfownUsd, ...presentShare(holdersUsd)])
  feesByMint = new Map(report.coins.map((c) => [c.baseMint, c]))
  if (box) box.innerHTML = `
    <div class="tot"><span class="lab">Fees generated</span><span class="big">${money.show(money.round(creatorUsd) + money.round(holdersUsd) + money.round(lfownUsd))}</span></div>
    <div class="tot"><span class="lab">To creators</span><span class="big">${money.show(creatorUsd)}</span></div>
    ${holdersUsd ? `<div class="tot"><span class="lab">To holders</span><span class="big">${money.show(holdersUsd)}</span></div>` : ''}
    <a class="tot link" href="${TREASURY}" target="_blank" rel="noopener"><span class="lab">To the LFOWN DAO ↗</span><span class="big">${money.show(lfownUsd)}</span></a>`

  // The report lands after the cards are drawn, so fill in the lines it feeds.
  for (const [mint, earned] of feesByMint) {
    const slot = document.querySelector(`.earned[data-mint="${CSS.escape(mint)}"]`)
    if (slot) slot.innerHTML = `<span>${usd(earned.totalUsd)} in fees</span><span>${usd(earned.lfownUsd)} to the DAO</span>`
  }
  // And a list ordered by a figure that did not exist yet was ordered on zeroes.
  if (listState.key === 'fees') paintSections?.()
}

let feesByMint = new Map()
// Set by renderList, so the fee report can reorder what it just filled in.
let paintSections = null

// ── detail ───────────────────────────────────────────────────────────────────
async function renderCoin(mint) {
  clearSessionHooks()
  closeChat()
  view.innerHTML = '<p class="skel">Loading coin…</p>'

  // Everything that does not depend on anything else is started at once, and only
  // what the first paint genuinely needs is waited on. The page used to wait for the
  // fee report — seven seconds whenever its cache had just turned over — before
  // drawing a single pixel of a coin it already had in hand.
  const code = import('./trade.js')
  // Paying in SOL or USDC is a Jupiter swap into the ownership coin, landed before
  // the curve trade. funding.js explains why the two cannot share a transaction.
  const money = import('./funding.js')
  const report = feesByMint.size
    ? Promise.resolve(null)
    : fetch('/api/fees').then((r) => r.json()).catch((e) => {
        console.error('fee report unavailable:', e.message)
        return null
      })

  // Straight from chain, not from the cached list: a coin launched moments ago is
  // not in the catalogue yet, and its own page has no business refusing to open.
  // The list failing is no reason to refuse a coin: its own lookup comes next.
  let coin = (await launches().catch(() => [])).find((c) => c.baseMint === mint)
  if (!coin) {
    const res = await fetch(`/api/launch/${mint}`).catch(() => null)
    if (!res?.ok) {
      view.innerHTML = res?.status === 404
        ? '<p class="skel">No pool for this mint. <a href="/">Back to the list</a>.</p>'
        : '<p class="skel">This coin could not be loaded right now. Try again in a minute, or <a href="/">back to the list</a>.</p>'
      return
    }
    coin = await res.json()
  }

  const { loadPool, quote, buildSwap, creatorFees, vaultFees, buildClaimAll,
          graduatedFees, connection, tokenSupply, tokenBalances } = await code
  let state
  try { state = await loadPool(coin.pool) } catch (e) {
    view.innerHTML = `<p class="skel">Could not read the pool: ${esc(explain(e, 'loading pool'))}</p>`
    return
  }

  const { planTwoStep, runTwoStep, pairToPay } = await import('./two-step.js')
  const { daoCoin, USDC } = await import('../lib/futarchy-amm.mjs')
  const { PAY_WITH, payWith, quoteSwap, buildSwapTx, balanceOf,
          GAS_RESERVE, COIN_DECIMALS } = await money
  // Laid out as traders expect a token page: the coin and its numbers across the top, the
  // chart and the room under it, the trade and everything about the coin down the side.
  view.classList.add('wide')
  const created = coin.createdAt ?? null
  view.innerHTML = `
    <a class="back" href="/">← All coins</a>
    <header class="coin-bar">
      <div class="coin-id">
        <img alt="" width="56" height="56" hidden>
        <div>
          <h2>${esc(coin.symbol ?? '—')}</h2>
          <div class="coin-sub">${esc(coin.name ?? '')} <span>· paired with ${esc(coin.quoteSymbol)}</span></div>
        </div>
        <div class="coin-tools">
          <div class="coin-links" id="coin-links" hidden></div>
          <div class="share">
            <button class="share-btn" type="button" id="share-btn" aria-haspopup="menu" aria-expanded="false">${ICONS.share}<span>Share</span></button>
            <div class="share-menu" id="share-menu" role="menu" hidden>
              <a role="menuitem" id="share-x" target="_blank" rel="noopener">${ICONS.x}<span>Post on X</span></a>
              <button role="menuitem" type="button" id="share-copy">${ICONS.link}<span>Copy link</span></button>
            </div>
          </div>
        </div>
      </div>
      <div class="coin-hero">
        <div><b id="h-price">—</b><span id="h-change"></span></div>
        <div class="hero-cap"><b id="h-mcap">—</b><span>Market cap</span></div>
      </div>
      <dl class="tiles">
        <div><dt>Market cap</dt><dd id="t-mcap">—</dd></div>
        <div><dt>Price</dt><dd id="t-price">—</dd><span class="tile-sub" id="stat-price">${esc(priceLabel(state.price))} ${esc(coin.quoteSymbol)}</span></div>
        <div><dt>24h</dt><dd id="t-change">—</dd></div>
        <div><dt>Volume 24h</dt><dd id="t-vol">—</dd></div>
        <div><dt>${state.isMigrated ? 'Pool' : 'Liquidity'}</dt><dd id="t-liq">${state.isMigrated ? 'DAMM v2' : '—'}</dd></div>
        <div><dt>Bonding</dt><dd id="stat-progress">${state.isMigrated ? '100%' : `${(state.progress * 100).toFixed(1)}%`}</dd>${state.isMigrated ? '<span class="tile-sub">graduated</span>' : ''}</div>
      </dl>
    </header>

    <div class="coin-grid" data-pane="chat">
      <section class="panel chart" id="chart"></section>
      <nav class="coin-tabs" aria-label="Coin sections">
        <button type="button" data-pane="chat" aria-pressed="true">Chat</button>
        <button type="button" data-pane="about" aria-pressed="false">About</button>
      </nav>

      <aside class="coin-side">
        <section class="panel accent trade" id="trade-panel">
          <button type="button" class="sheet-close" aria-label="Close">×</button>
          <div class="tabs">
            <button type="button" data-side="buy" aria-pressed="true">Buy</button>
            <button type="button" data-side="sell" aria-pressed="false">Sell</button>
          </div>
          <span class="lab pay-lab" id="pay-lab" hidden>Receive in</span>
          <div class="pay" id="pay-with" hidden></div>
          <div class="amount-head">
            <label class="lab" id="amount-label" for="amount">Amount in ${esc(coin.quoteSymbol)}</label>
            <span class="held" id="pay-line" hidden></span>
          </div>
          <div class="amount-field">
            <input id="amount" type="number" min="0" step="any" placeholder="0.0">
            <button class="max" type="button" id="amount-max" hidden>Max</button>
          </div>
          <div class="quote" id="quote-out">Enter an amount.</div>
          <button class="btn" id="do-trade" disabled>Buy ${esc(coin.symbol)}</button>
          <p class="hint" id="trade-status" style="margin-top:12px;font-size:.85rem;color:var(--ink-soft)"></p>
          <!-- The coin's own page on Jupiter, where both sides can be traded. A swap link with
               a pair Jupiter does not recognise yet falls back to its default, USDC into SOL. -->
          <div class="open-in-wallet" id="open-in-wallet" hidden></div>
          <a class="btn ghost jup" id="jup-link" href="https://jup.ag/tokens/${esc(coin.baseMint)}" target="_blank" rel="noopener">Trade on Jupiter ↗</a>
        </section>

        <section class="panel about">
          <h3>About ${esc(coin.symbol ?? '')}</h3>
          <p class="about-text" id="about-text">…</p>
          <div class="moves" id="moves">${['5m', '1h', '6h', '24h'].map((k) => `<div data-k="${k}"><span>${k.toUpperCase()}</span><b>—</b></div>`).join('')}</div>
          <div class="flow" id="flow"></div>
          ${state.isMigrated ? '' : `<div class="bond"><div class="bond-head"><span>Bonding curve</span><span id="stat-raised">${fmt(state.raised)} / ${fmt(state.threshold)} ${esc(coin.quoteSymbol)}</span></div>
            <div class="progress"><i id="bar-fill" style="width:${(state.progress * 100).toFixed(1)}%"></i></div></div>`}
          <dl class="facts">
            <div class="m-only"><dt>Volume 24h</dt><dd id="f-vol">—</dd></div>
            <div class="m-only"><dt>${state.isMigrated ? 'Pool' : 'Liquidity'}</dt><dd id="f-liq">${state.isMigrated ? 'DAMM v2' : '—'}</dd></div>
            <div><dt>Paired with</dt><dd><a href="/launch?quote=${encodeURIComponent(coin.quoteSymbol)}">${esc(coin.quoteSymbol)}</a></dd></div>
            <div><dt>Launchpad</dt><dd>LFOWN · Meteora DBC</dd></div>
            <div><dt>Status</dt><dd>${state.isMigrated ? 'Graduated to DAMM v2' : 'On the curve'}</dd></div>
            <div><dt>Supply</dt><dd id="f-supply">—</dd></div>
            <div><dt>Creator</dt><dd><a href="/creator/${esc(coin.creator)}">${esc(short(coin.creator))}</a></dd></div>
            ${coin.feeWallet && coin.feeWallet !== coin.creator ? `<div><dt>Fees go to</dt><dd><a href="/creator/${esc(coin.feeWallet)}">${esc(short(coin.feeWallet))}</a></dd></div>` : ''}
            ${created ? `<div><dt>Created</dt><dd>${esc(new Date(created * 1000).toLocaleDateString())}</dd></div>` : ''}
            <div><dt>Mint</dt><dd><button type="button" class="copy" data-copy="${esc(coin.baseMint)}">${esc(short(coin.baseMint))}</button></dd></div>
            <div><dt>Pool</dt><dd><a href="https://solscan.io/account/${esc(coin.pool)}" target="_blank" rel="noopener">${esc(short(coin.pool))} ↗</a></dd></div>
          </dl>
          <div id="creator-fees"></div>
        </section>
      </aside>

      <section class="panel chat-room" id="coin-chat"></section>
    </div>
    <div class="buy-bar">
      <button type="button" class="btn" data-open="buy">Buy</button>
      <button type="button" class="btn ghost" data-open="sell">Sell</button>
    </div>
    <div class="sheet-scrim" hidden></div>`
  // Phones: the chat and About share the space under the chart as two tabs, and the trade
  // panel is a sheet that the bar at the bottom opens.
  const grid = view.querySelector('.coin-grid')
  view.querySelectorAll('.coin-tabs button').forEach((b) => b.addEventListener('click', () => {
    grid.dataset.pane = b.dataset.pane
    view.querySelectorAll('.coin-tabs button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
  }))
  const scrim = view.querySelector('.sheet-scrim')
  const sheet = (open) => {
    grid.classList.toggle('sheet-open', open)
    scrim.hidden = !open
    document.body.classList.toggle('sheet-lock', open)
  }
  view.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => {
    view.querySelector(`#trade-panel .tabs [data-side="${b.dataset.open}"]`)?.click()
    sheet(true)
    setTimeout(() => view.querySelector('#amount')?.focus(), 250)
  }))
  scrim.addEventListener('click', () => sheet(false))
  view.querySelector('.sheet-close').addEventListener('click', () => sheet(false))
  view.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied' } catch { b.textContent = 'Copy failed' }
    setTimeout(() => { b.textContent = short(b.dataset.copy) }, 1200)
  }))

  // What each wallet in the room holds of this coin, in dollars, at today's price: the last
  // trade's, once the chart has read them. Never the curve's own price on a graduated coin,
  // which stopped at the migration while the coin went on trading on its Meteora pool.
  let chartReady = null
  const priceNow = () => (chartCache.mint === coin.baseMint && chartCache.points.length
    ? chartCache.points[chartCache.points.length - 1].price
    : state.isMigrated ? 0 : state.price)
  const holdings = async (wallets) => {
    const [amounts] = await Promise.all([tokenBalances(coin.baseMint, wallets), chartReady])
    return new Map([...amounts].map(([w, n]) => [w, n * priceNow() * (coin.quoteUsdPrice ?? 0)]))
  }
  const tags = (wallet) => [
    ...(wallet === coin.creator ? ['creator'] : []),
    ...(coin.feeWallet && coin.feeWallet !== coin.creator && wallet === coin.feeWallet ? ['fee wallet'] : []),
  ]
  openChat(view.querySelector('#coin-chat'), coin.baseMint, `${coin.symbol ?? 'Coin'} chat`, { tags, holdings })
  tokenSupply(coin.baseMint)
    .then((n) => { coin.supply = n; paintMarket(coin, state) })
    .catch((e) => console.error('supply unavailable:', e.message))

  // The picture lives behind another request. The panel is drawn with the slot
  // empty and the image dropped in when it lands, rather than holding the page back.
  artwork(coin).then((src) => {
    const slot = view.querySelector('.coin-id img')
    if (src && slot) { slot.src = safeUrl(thumb(src)); slot.hidden = false }
  })
  wireShare(coin)
  track('coin_open')
  offerWalletApps(view.querySelector('#open-in-wallet'), {
    available,
    onShow: () => { track('coin_mobile_no_wallet'); paintConnect() },
    onOpen: () => track('open_in_wallet'),
  })
  metadata(coin).then((meta) => {
    const about = view.querySelector('#about-text')
    if (about) about.textContent = String(meta?.description ?? '').trim() || 'No description.'
    const box = view.querySelector('#coin-links')
    const links = socialLinks(meta)
    if (!box || !links.length) return
    box.innerHTML = links.map((l) =>
      `<a class="social ${l.kind}" href="${safeUrl(l.href)}" target="_blank" rel="noopener nofollow ugc" title="${esc(l.label)}" aria-label="${esc(l.label)}">${ICONS[l.kind]}</a>`).join('')
    box.hidden = false
  })

  chartReady = paintChart(coin, state).then(() => paintMarket(coin, state))

  // The fee report is the slowest thing on this page by a wide margin, so the panel
  // is drawn from what the pool already knows and redrawn once the report lands.
  paintFees(coin, state, { creatorFees, vaultFees, buildClaimAll, graduatedFees, connection })
  report.then((rep) => {
    if (!rep?.coins) return
    feesByMint = new Map(rep.coins.map((c) => [c.baseMint, c]))
    paintFees(coin, state, { creatorFees, vaultFees, buildClaimAll, graduatedFees, connection })
  })

  /**
   * After a trade the numbers are stale, but re-rendering the view makes the page
   * jump under the cursor. Patch the four values that moved and leave the DOM alone.
   */
  async function refreshStats() {
    try {
      const next = await loadPool(coin.pool)
      Object.assign(state, next)
      if ($('#bar-fill')) $('#bar-fill').style.width = `${(next.progress * 100).toFixed(1)}%`
      if ($('#stat-raised')) $('#stat-raised').textContent = `${fmt(next.raised)} / ${fmt(next.threshold)} ${coin.quoteSymbol}`
      $('#stat-progress').textContent = next.isMigrated ? '100%' : `${(next.progress * 100).toFixed(1)}%`
      paintFees(coin, next, { creatorFees, vaultFees, buildClaimAll, graduatedFees, connection })
      await paintChart(coin, next, { refetch: true })
      paintMarket(coin, next)
    } catch { /* the numbers stay as they were, which is better than a broken page */ }
  }

  window.__refreshCoinStats = refreshStats

  /**
   * A curve that has just filled is stuck: the migration is permissionless, so it
   * waits for whoever cranks it first. Telling the keeper now turns a bar sitting
   * at 100% for up to ten minutes into a few seconds.
   *
   * The buyer is not made to wait on it and never sees it fail — the sweep is still
   * there, and a coin that did not graduate this second is not their problem.
   */
  async function nudgeGraduation() {
    if (state.isMigrated || state.progress < 1) return
    status.textContent = 'Curve filled — graduating to Meteora…'
    try {
      const res = await fetch('/api/graduate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mint: coin.baseMint }),
      })
      const body = await res.json()
      if (body.ok) {
        status.innerHTML = `Graduated — <a href="https://solscan.io/tx/${esc(body.signature)}" target="_blank" rel="noopener">${esc(body.signature.slice(0, 8))}…</a>`
      } else {
        console.error('graduation declined:', body.reason ?? body.error)
        status.textContent = ''
      }
    } catch (e) {
      console.error('graduation request failed:', e.message)
      status.textContent = ''
    }
    await refreshStats()
  }


  let side = 'buy'
  // What the buyer is spending. The ownership coin by default; SOL or USDC gets
  // routed into it first. Selling always returns the ownership coin, so the choice
  // only exists on the buy side.
  let payVia = coin.quoteMint
  const amount = $('#amount')
  const out = $('#quote-out')
  const action = $('#do-trade')
  const status = $('#trade-status')
  const payBox = $('#pay-with')
  const payLab = $('#pay-lab')
  const payLine = $('#pay-line')
  const maxBtn = $('#amount-max')
  let latest = null
  // The Jupiter route, when the trade is against SOL or USDC rather than the
  // pair. Null means the coin's own pool is traded directly: curve or DAMM v2.
  let jupPlan = null
  // The same trade through the pair, in two steps, when Jupiter will not take the coin
  // itself. two-step.js explains why it is two.
  let viaPlan = null
  // Jupiter refuses coins outright rather than amounts, so once is enough to ask.
  let jupRefuses = false
  // Quotes overlap when someone types quickly; only the last one asked for may be shown.
  let quoteRun = 0
  // A trade is being signed: a fresh quote must not hand the button back in the middle.
  let trading = false
  const pair = { mint: coin.quoteMint, symbol: coin.quoteSymbol, decimals: state.quoteDecimals }

  const spending = () => (side === 'sell'
    ? coin.symbol
    : payVia === coin.quoteMint ? coin.quoteSymbol : payWith(payVia).symbol)

  function syncLabels() {
    $('#amount-label').textContent = `Amount in ${spending()}`
    action.textContent = `${side === 'buy' ? 'Buy' : 'Sell'} ${coin.symbol}`
  }

  /** The asset being spent: whatever was picked to buy with, or the coin being sold. */
  const spendingMint = () => (side === 'sell' ? coin.baseMint : payVia)
  /** Set only when spending one of SOL or USDC — the quote coin and the base are ours. */
  const spendingVia = () => (side === 'buy' ? payWith(payVia) : null)

  let payRun = 0
  function paintPay() {
    // The same three buttons on both sides, meaning opposite things: what is spent
    // on a buy, what is received on a sell. Only the sale needs saying out loud —
    // on the buy side the amount box underneath already reads "Amount in CARS".
    payLab.hidden = side !== 'sell'
    payBox.hidden = false
    // A meme paired with SOL already trades in SOL: it is not offered a second time.
    const options = [{ mint: coin.quoteMint, symbol: coin.quoteSymbol }, ...PAY_WITH.filter((p) => p.mint !== coin.quoteMint)]
    payBox.innerHTML = options.map((o) =>
      `<button type="button" data-mint="${esc(o.mint)}" aria-pressed="${String(o.mint === payVia)}">${esc(o.symbol)}</button>`).join('')
    payBox.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      payVia = b.dataset.mint
      jupPlan = null
      viaPlan = null
      paintPay()
      syncLabels()
      amount.dispatchEvent(new Event('input'))
    }))
    paintHeld()
  }

  /**
   * How many decimals a figure of this size deserves. Half a million memecoins do not
   * need six, and Max used to drop the whole tail into the field: `518907.524609`,
   * which the browser then drew with the locale's decimal comma, directly under a
   * balance whose comma was a thousands separator. Two commas, opposite meanings.
   */
  const places = (n) => (n >= 1000 ? 0 : n >= 1 ? 4 : 6)
  /** Always down. A balance rounded up claims tokens the wallet does not hold. */
  const trunc = (n, d) => Math.floor(n * 10 ** d) / 10 ** d

  // What they hold of whatever is being spent, so a trade is not proposed against an
  // empty wallet — and so Max has a number to fill in. Shown while selling too: that
  // is where "all of it" is the amount most people actually want.
  let heldNow = 0
  function paintHeld() {
    const run = ++payRun
    payLine.hidden = true
    maxBtn.hidden = true
    if (!session) return
    const pay = spendingVia()
    balanceOf(connection, session.address, spendingMint(), { native: Boolean(pay?.native) })
      .then((held) => {
        if (run !== payRun) return
        heldNow = held
        payLine.hidden = false
        payLine.textContent = `${fmt(trunc(held, places(held)), places(held))} ${spending()}`
        maxBtn.hidden = !held
      })
      .catch((e) => console.error('balance unavailable:', e.message))
  }

  // Native SOL has to keep enough back to pay for the transaction it is funding;
  // floored at the token's own precision, because a float that rounds up spends
  // one unit more than the wallet holds and the whole thing simply fails.
  maxBtn.addEventListener('click', () => {
    const pay = spendingVia()
    // Spending the pair itself means its own decimals, which need not be the coin's.
    const decimals = pay?.decimals ?? (side === 'buy' ? state.quoteDecimals : COIN_DECIMALS)
    const spendable = Math.max(0, trunc(heldNow - (pay?.native ? GAS_RESERVE.trade : 0), decimals))
    // Trimmed to the same precision the balance is shown at, so the field holds a
    // number somebody can read back rather than a six-decimal tail.
    const value = trunc(spendable, places(spendable))
    amount.value = value ? String(value) : ''
    amount.dispatchEvent(new Event('input'))
  })

  paintPay()
  onSession('pay', paintPay)

  document.querySelectorAll('#trade-panel .tabs button').forEach((b) => b.addEventListener('click', () => {
    side = b.dataset.side
    document.querySelectorAll('#trade-panel .tabs button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
    jupPlan = null
    viaPlan = null
    paintPay()
    syncLabels()
    amount.dispatchEvent(new Event('input'))
  }))

  let timer
  amount.addEventListener('input', () => {
    clearTimeout(timer)
    const run = ++quoteRun
    const value = Number(amount.value)
    if (!value || value <= 0) { out.textContent = 'Enter an amount.'; action.disabled = true; return }
    out.textContent = 'Pricing…'
    action.disabled = true
    timer = setTimeout(async () => {
      try {
        jupPlan = null
        viaPlan = null
        latest = null
        // Paying in the pair itself goes straight to the coin's own pool, SOL included (the
        // SDKs wrap it): the curve, or the DAMM v2 pool once the coin has graduated. SOL or
        // USDC on a coin paired with something else goes through Jupiter in one transaction
        // when Jupiter takes the coin, and through the pair in two when it does not — which
        // since 21 Dec 2026 is every LFOwn meme.
        const via = payVia === coin.quoteMint ? null : payWith(payVia)
        let receiving, symbol
        let direct = null, twoStep = null, own = null

        if (via) {
          // One route, one transaction. Jupiter goes through this very curve, so the
          // pool still charges its fees — and a single end-to-end quote applies the
          // slippage allowance once rather than stacking it across two hops.
          if (!jupRefuses) {
            direct = await quoteSwap(side === 'buy'
              ? { inMint: via.mint, inDecimals: via.decimals, outMint: coin.baseMint, outDecimals: COIN_DECIMALS, uiAmount: value }
              : { inMint: coin.baseMint, inDecimals: COIN_DECIMALS, outMint: via.mint, outDecimals: via.decimals, uiAmount: value })
              .catch((e) => {
                if (e?.code === 'TOKEN_NOT_TRADABLE') jupRefuses = true
                else if (e?.code !== 'NO_ROUTES_FOUND') throw e
                return null
              })
            if (run !== quoteRun) return
          }
          if (!direct) {
            twoStep = await planTwoStep({ side, uiAmount: value, pay: via, pair, quotePool: (q) => quote(state, q) })
          }
          if (run !== quoteRun) return
          receiving = (direct ?? twoStep).out
          symbol = side === 'buy' ? coin.symbol : via.symbol
          if (!receiving) {
            // A sale through the pair that brings in none of it is the empty curve, not the route.
            out.innerHTML = side === 'sell' && twoStep && !twoStep.first && !state.isMigrated
              ? `<span class="warn-text">Nothing to sell against yet — the curve holds no ${esc(coin.quoteSymbol)}.</span>`
              : '<span class="warn-text">No route for that amount right now.</span>'
            return
          }
        } else {
          own = await quote(state, { amountIn: value, sellingBase: side === 'sell' })
          if (run !== quoteRun) return
          receiving = own.out
          symbol = side === 'buy' ? coin.symbol : coin.quoteSymbol
          if (!receiving) {
            // Selling into an empty curve: honest zero rather than a confusing one.
            out.innerHTML = side === 'sell' && !state.isMigrated
              ? `<span class="warn-text">Nothing to sell against yet — the curve holds no ${esc(coin.quoteSymbol)}.</span>`
              : '<span class="warn-text">That amount is too small to buy anything.</span>'
            return
          }
        }

        // Price impact is not shown when there is nothing to say, and is not hidden
        // when there is: a route can cost several percent on a thin coin, and that is
        // real money leaving the wallet quietly.
        jupPlan = direct
        viaPlan = twoStep
        latest = own
        const impact = (direct ?? twoStep ?? own).impactPct ?? 0
        out.innerHTML = `
          <div class="line"><span>To receive</span><b>${fmt(receiving, places(receiving))} ${esc(symbol)}</b></div>
          <div class="line"><span>Max slippage</span><b>${twoStep ? '1% per step' : '1%'}</b></div>` +
          (impact >= 1 ? `<div class="line"><span>Price impact</span><b class="warn-text">${impact.toFixed(2)}%</b></div>` : '') +
          (twoStep ? `<div class="line"><span>Route</span><b>${esc((side === 'buy' ? [via.symbol, pair.symbol, coin.symbol] : [coin.symbol, pair.symbol, via.symbol]).join(' → '))}</b></div>
          <div class="line"><span>Signatures</span><b>2</b></div>` : '') +
          (twoStep?.leftover > twoStep?.first?.out * 0.005
            ? `<div class="line"><span>Curve nearly full</span><b class="warn-text">${fmt(twoStep.leftover, places(twoStep.leftover))} ${esc(pair.symbol)} stays in your wallet</b></div>` : '')
        action.disabled = trading
      } catch (e) {
        if (run !== quoteRun) return
        if (['TOKEN_NOT_TRADABLE', 'NO_ROUTES_FOUND'].includes(e?.code) && payVia !== coin.quoteMint) {
          // Not even the pair has a route (ACCRUE, or SOL into LFOWN), so there is no trip.
          // The coin's own pool still trades. Say so, and make the pair one click away.
          const via = payWith(payVia)?.symbol ?? 'that'
          const verb = side === 'buy' ? `bought with ${via}` : `sold for ${via}`
          // SOL has no way into LFOWN, but USDC does: straight through its DAO's pool.
          const viaUsdc = payVia !== USDC && daoCoin(USDC, coin.quoteMint)
          const instead = side === 'buy' ? `Buy it with ${coin.quoteSymbol}` : `Sell it for ${coin.quoteSymbol}`
          out.innerHTML = `<span class="warn-text">There is no ${esc(via)} route for ${esc(coin.quoteSymbol)} right now, so ${esc(coin.symbol)} cannot be ${esc(verb)}. ${esc(instead)} instead — that goes straight to its own pool.</span>
            <button type="button" class="btn ghost" id="use-pair">Use ${esc(coin.quoteSymbol)}</button>${
              viaUsdc ? '<button type="button" class="btn ghost" id="use-usdc">Use USDC</button>' : ''}`
          out.querySelector('#use-usdc')?.addEventListener('click', () => payBox.querySelector(`[data-mint="${USDC}"]`)?.click())
          out.querySelector('#use-pair')?.addEventListener('click', () => payBox.querySelector(`[data-mint="${coin.quoteMint}"]`)?.click())
          return
        }
        out.innerHTML = `<span class="warn-text">${esc(explain(e, 'quote'))}</span>`
      }
    }, 350)
  })

  function finished(signature) {
    track('traded')
    status.innerHTML = `Done — <a href="https://solscan.io/tx/${signature}" target="_blank" rel="noopener">${signature.slice(0, 8)}…${signature.slice(-8)}</a>`
    // A quote still on its way was for the amount just traded.
    clearTimeout(timer)
    quoteRun++
    amount.value = ''
    out.textContent = 'Enter an amount.'
    action.disabled = true
    setTimeout(async () => {
      // The balance on the label row is now wrong by exactly what was just traded.
      paintHeld()
      await refreshStats()
      await nudgeGraduation()
    }, 2000)
  }

  /**
   * The first step landed and the second did not: the wallet holds the pair. A buy is one
   * ordinary purchase from done, so the panel is set up for it. A sale has nothing left
   * for the panel to do — the coin is sold — so the last swap gets its own button.
   */
  function offerToFinish(plan, received, why) {
    const held = `${fmt(trunc(received, places(received)), places(received))} ${esc(pair.symbol)}`
    if (plan.side === 'buy') {
      status.innerHTML = `<span class="warn-text">Step 1 went through: you now hold ${held}. Step 2 did not: ${esc(why)} The amount is filled in above — press Buy to finish.</span>`
      document.querySelector('#trade-panel .tabs [data-side="buy"]')?.click()
      payBox.querySelector(`[data-mint="${coin.quoteMint}"]`)?.click()
      // Written out in full: a small amount of an 8- or 9-decimal pair would print as 1e-7.
      amount.value = trunc(received, pair.decimals).toFixed(pair.decimals).replace(/\.?0+$/, '')
      amount.dispatchEvent(new Event('input'))
      return
    }
    status.innerHTML = `<span class="warn-text">${esc(coin.symbol)} is sold: you now hold ${held}. Swapping it into ${esc(plan.pay.symbol)} did not go through: ${esc(why)}</span>
      <button type="button" class="btn ghost" id="finish-sale">Swap ${held} to ${esc(plan.pay.symbol)}</button>`
    status.querySelector('#finish-sale').addEventListener('click', async (ev) => {
      ev.currentTarget.disabled = true
      trading = true
      action.disabled = true
      try {
        const wallet = await ensureWallet()
        // No floor from the first attempt: the price may have left it for good. The wallet
        // shows what this one returns, and it is still held to 1%.
        finished(await pairToPay({
          connection, wallet, pay: plan.pay, pair, uiAmount: received, floor: 0,
          say: (text) => { status.textContent = text.charAt(0).toUpperCase() + text.slice(1) },
        }))
      } catch (e) {
        const reason = explain(e, 'finishing the sale')
        if (e?.code === 'UNCONFIRMED') status.innerHTML = `<span class="warn-text">${esc(reason)}</span>`
        else offerToFinish(plan, received, reason)
      } finally {
        trading = false
      }
    })
  }

  action.addEventListener('click', async () => {
    action.disabled = true
    trading = true
    // Held here: typing in the field while the wallet is open replaces the one on screen.
    const plan = viaPlan
    track('trade_click')
    try {
      status.textContent = 'Connecting wallet…'
      const wallet = await ensureWallet()

      if (plan) {
        finished(await runTwoStep({
          plan, coin, connection, wallet,
          quotePool: (q) => quote(state, q),
          buildPool: (o) => buildSwap(state, o),
          refresh: async () => Object.assign(state, await loadPool(coin.pool)),
          say: (text) => { status.textContent = text },
        }))
        return
      }

      // One signature otherwise. Against SOL or USDC that is Jupiter's own route,
      // which passes through this coin's pool; against the pair it is the pool on its
      // own — the curve, or the DAMM v2 pool once the coin has graduated.
      status.textContent = 'Building the swap…'
      const tx = jupPlan
        ? await buildSwapTx(jupPlan.quote, wallet.address)
        : await buildSwap(state, {
            owner: wallet.address,
            amountIn: Number(amount.value),
            minimumOut: latest?.minimumOut ?? 0,
            sellingBase: side === 'sell',
          })
      status.textContent = 'Waiting for your signature…'
      const signature = await wallet.signAndSend(tx, connection)
      finished(signature)
    } catch (e) {
      const why = explain(e, 'trade')
      trading = false
      if (e?.received > 0) {
        paintHeld()
        offerToFinish(plan, e.received, why)
        return
      }
      status.innerHTML = `<span class="warn-text">${esc(why)}</span>`
      action.disabled = false
    } finally {
      trading = false
    }
  })
}

/**
 * The price of a coin over its own life, drawn from its trades.
 *
 * Every reading is a real swap: what it paid, in the ownership coin it is paired
 * with. What is drawn is not one point per swap, though. Trades arrive in bursts —
 * hundreds inside a minute at a launch — and plotting each one against the clock
 * turns a busy minute into a vertical wall. The span is divided into even slices
 * and each slice is drawn at its closing price, which is how price charts have
 * always been read.
 *
 * The line through those closings is a monotone cubic. It curves, but it is not
 * free to invent: between two closings it can never leave the range they bound, so
 * no smoothing ever shows a price nobody paid.
 */
const RANGES = [
  { id: '1h', label: '1H', seconds: 3600 },
  { id: '24h', label: '24H', seconds: 86400 },
  { id: 'all', label: 'All', seconds: null },
]

let chartRange = 'all'
let chartCache = { mint: null, points: [] }

function geometry() {
  // Everything inside an SVG scales with its viewBox, labels included, so a chart
  // authored at 800 units wide and shown in a 335-pixel column renders its 9-unit
  // axis text at under 4 pixels. Narrow screens get their own geometry.
  const narrow = matchMedia('(max-width: 640px)').matches
  // On a phone the chart is the line alone, edge to edge, with its last price pinned to the
  // right as a label: axis numbers at that size are noise nobody can read.
  return narrow
    ? { W: 360, H: 250, PAD: { top: 16, right: 12, bottom: 8, left: 8 }, slices: 60, tick: 8, bare: true }
    : { W: 800, H: 300, PAD: { top: 14, right: 92, bottom: 20, left: 6 }, slices: 90, tick: 9 }
}

/**
 * A price as a person reads it. `9.42e-5` is a correct way to write this number and
 * a useless way to look at it, and these coins are all priced down there.
 */
function priceLabel(v, digits = 4) {
  if (!v || !isFinite(v)) return '0'
  if (v >= 1) return v.toLocaleString('en-US', { maximumFractionDigits: 4 })
  const places = Math.min(18, Math.max(2, digits - Math.floor(Math.log10(v)) - 1))
  const out = v.toFixed(places)
  return out.includes('.') ? out.replace(/0+$/, '').replace(/\.$/, '') : out
}

/**
 * Even slices of the span, each held at the price it closed on.
 *
 * A slice nobody traded in carries the one before it forward. Skipping it instead
 * would leave the curve to run a smooth diagonal across an hour where nothing
 * happened, drawing a gradual drift that never took place — the price of a pool
 * only moves when someone trades. Carried forward, quiet stretches read as the flat
 * lines they were, and the curve bends only where money actually changed hands.
 */
function slice(points, count) {
  if (points.length < 2) return points.map((p) => ({ t: p.t, price: p.price }))
  const t0 = points[0].t
  const span = Math.max(1, points[points.length - 1].t - t0)
  const width = span / count

  const closes = new Array(count).fill(null)
  for (const p of points) {
    closes[Math.min(count - 1, Math.floor((p.t - t0) / width))] = p.price // last write is the close
  }

  const out = []
  let carry = points[0].price
  for (let i = 0; i < count; i++) {
    if (closes[i] !== null) carry = closes[i]
    out.push({ t: t0 + (i + 0.5) * width, price: carry })
  }
  return out
}

/**
 * Monotone cubic through the points (Fritsch–Carlson tangents).
 *
 * Plain splines overshoot: give one a rise followed by a plateau and it draws a
 * bump above every price in the data. Clamping the tangents where the slope turns
 * is what keeps the curve inside what actually happened.
 */
function curve(pts) {
  const n = pts.length
  const at = (i) => `${pts[i].x.toFixed(1)} ${pts[i].y.toFixed(1)}`
  if (n === 0) return ''
  if (n === 1) return `M${at(0)}`
  if (n === 2) return `M${at(0)} L${at(1)}`

  const dx = [], m = []
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1].x - pts[i].x || 1e-6
    m[i] = (pts[i + 1].y - pts[i].y) / dx[i]
  }
  const t = [m[0]]
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) { t[i] = 0; continue } // a turning point stays a corner
    const w1 = 2 * dx[i] + dx[i - 1]
    const w2 = dx[i] + 2 * dx[i - 1]
    t[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i])
  }
  t[n - 1] = m[n - 2]

  let d = `M${at(0)}`
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3
    d += ` C${(pts[i].x + h).toFixed(1)} ${(pts[i].y + t[i] * h).toFixed(1)},` +
         ` ${(pts[i + 1].x - h).toFixed(1)} ${(pts[i + 1].y - t[i + 1] * h).toFixed(1)},` +
         ` ${at(i + 1)}`
  }
  return d
}

async function paintChart(coin, state, { refetch = false } = {}) {
  const box = $('#chart')
  if (!box) return

  if (refetch || chartCache.mint !== coin.baseMint) {
    if (chartCache.mint !== coin.baseMint) {
      chartRange = 'all'
      box.innerHTML = '<div class="lab"><span>Price</span></div><div class="chart-loading" role="status" aria-label="Loading the chart"><i></i></div>'
    }
    let points = []
    try {
      const body = await fetch(`/api/chart/${encodeURIComponent(coin.baseMint)}`).then((r) => r.json())
      points = body.points ?? []
      if (body.error) console.error('chart unavailable:', body.error)
    } catch (e) {
      console.error('chart request failed:', e.message)
    }
    chartCache = { mint: coin.baseMint, points }
  }
  drawChart(box, coin)
}

/**
 * A dollar price, readable however small: $0.0₆674 says "six zeros, then 674", which a
 * tile has room for and $0.000000674 does not.
 */
const priceUsd = (n) => {
  if (!isFinite(n) || n <= 0) return '$0'
  if (n >= 0.01) return compact(n)
  // The zeros between the point and the first digit: 6 for 0.000000674, 4 for 0.00001.
  const zeros = Math.ceil(-Math.log10(n)) - 1
  if (zeros < 4) return `$${priceLabel(n, 3)}`
  const digits = Math.round(n * 10 ** (zeros + 3)).toString().slice(0, 3).replace(/0+$/, '')
  return `$0.0<sub>${zeros}</sub>${digits}`
}

/** Dollars, short: $45.4K. */
const compact = (n) => {
  if (!isFinite(n) || n <= 0) return '$0'
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `$${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`
  if (n >= 1e3) return `$${(n / 1e3).toFixed(n >= 1e4 ? 1 : 2)}K`
  return n >= 0.01 ? `$${n.toFixed(2)}` : '$0'
}

/**
 * The numbers across the top and in About, from the pool and the trades the chart
 * already read: the price, the market cap, how it moved over 5 minutes to a day, and
 * who bought and sold in the last day.
 */
function paintMarket(coin, state) {
  const usd = coin.quoteUsdPrice ?? 0
  const points = chartCache.mint === coin.baseMint ? chartCache.points : []
  const last = points.length ? points[points.length - 1].price : state.price
  const now = Date.now() / 1000
  const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html }
  const pct = (v) => (v == null ? '—' : `<span class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '▲' : '▼'} ${Math.abs(v).toFixed(2)}%</span>`)
  // The change since `seconds` ago: against the last trade before then, or the first one inside.
  const since = (seconds) => {
    if (!points.length) return null
    const cut = now - seconds
    let ref = null
    for (const p of points) { if (p.t <= cut) ref = p.price; else break }
    if (ref == null) ref = points[0].t > cut ? points[0].price : null
    return ref ? (last / ref - 1) * 100 : null
  }

  set('t-price', usd ? priceUsd(last * usd) : '—')
  set('h-price', usd ? priceUsd(last * usd) : `${esc(priceLabel(last))} ${esc(coin.quoteSymbol)}`)
  set('stat-price', `${esc(priceLabel(last))} ${esc(coin.quoteSymbol)}`)
  if (coin.supply) {
    set('t-mcap', usd ? compact(last * coin.supply * usd) : '—')
    set('h-mcap', usd ? compact(last * coin.supply * usd) : '—')
    set('f-supply', fmt(coin.supply, 0))
  }
  set('t-change', pct(since(86400)))
  // The hero's change is over the coin's whole life, as the chart beneath it shows by default.
  set('h-change', points.length > 1 ? pct((last / points[0].price - 1) * 100) : '')
  if (!state.isMigrated) {
    const liq = usd ? compact(state.raised * usd) : `${fmt(state.raised)} ${esc(coin.quoteSymbol)}`
    set('t-liq', liq)
    set('f-liq', liq)
  }

  const day = points.filter((p) => p.t >= now - 86400)
  const buys = day.filter((p) => p.buy)
  const sells = day.filter((p) => !p.buy)
  const vol = (list) => list.reduce((s, p) => s + (p.quote ?? 0), 0) * usd
  set('t-vol', compact(vol(day)))
  set('f-vol', compact(vol(day)))

  for (const [k, sec] of [['5m', 300], ['1h', 3600], ['6h', 21600], ['24h', 86400]]) {
    const cell = document.querySelector(`#moves [data-k="${k}"] b`)
    if (cell) cell.innerHTML = pct(since(sec))
  }
  const bar = (a, b, left, right) => {
    const total = a + b
    const share = total ? (a / total) * 100 : 50
    return `<div class="flow-row"><span>${left}</span><span>${right}</span></div>
      <div class="flow-bar"><i class="buy" style="width:${share.toFixed(1)}%"></i><i class="sell" style="width:${(100 - share).toFixed(1)}%"></i></div>`
  }
  set('flow', day.length
    ? bar(buys.length, sells.length, `<b>${buys.length}</b> buys`, `<b>${sells.length}</b> sells`) +
      bar(vol(buys), vol(sells), `<b>${compact(vol(buys))}</b> bought`, `<b>${compact(vol(sells))}</b> sold`)
    : '<p class="flow-none">No trade in the last 24 hours.</p>')
}

function drawChart(box, coin) {
  const { W, H, PAD, slices, tick, bare } = geometry()
  const all = chartCache.points
  const range = RANGES.find((r) => r.id === chartRange)
  const now = Date.now() / 1000
  const cutoff = range.seconds ? now - range.seconds : 0
  const inRange = all.filter((p) => p.t >= cutoff)
  // The price in force when the window opens, every trade inside it, and that last price
  // held up to now: a quiet day is a flat line at the price it sat at, not an empty box.
  let before = null
  for (const p of all) { if (p.t < cutoff) before = p; else break }
  const points = [...(before ? [{ t: cutoff, price: before.price }] : []), ...inRange]
  if (points.length) points.push({ t: Math.max(now, points[points.length - 1].t), price: points[points.length - 1].price })
  const tradeCount = inRange.length

  const usd = coin.quoteUsdPrice ?? 0
  const buttons = RANGES.map((r) =>
    `<button type="button" data-range="${r.id}" aria-pressed="${String(r.id === chartRange)}">${esc(r.label)}</button>`).join('')

  const paint = (body, summary = '') => {
    box.innerHTML = `<div class="lab">
        <span>Price in ${esc(coin.quoteSymbol)}</span>
        ${summary}
        <span class="ranges">${buttons}</span>
      </div>${body}`
    box.querySelectorAll('.ranges button').forEach((b) => b.addEventListener('click', () => {
      chartRange = b.dataset.range
      drawChart(box, coin)
    }))
  }

  if (!all.length) return paint('<p class="empty">No trades yet — the chart starts with the first one.</p>')

  const series = slice(points, slices)
  const prices = series.map((p) => p.price)
  let lo = Math.min(...prices), hi = Math.max(...prices)
  if (hi === lo) { hi = lo * 1.2 || 1; lo *= 0.8 }
  const pad = (hi - lo) * 0.08
  // Clamped at zero: padding the bottom of a range that starts near nothing walks
  // the axis into negative prices, which do not exist.
  lo = Math.max(0, lo - pad); hi += pad

  const t0 = series[0].t, t1 = series[series.length - 1].t
  const last = points[points.length - 1]
  // The bare chart's last price, in a label at the right edge that the line runs into.
  const tag = usd ? `$${priceLabel(last.price * usd, 3)}` : priceLabel(last.price, 3)
  const tagW = tag.length * 6.6 + 14
  const plotW = W - PAD.left - (bare ? tagW + 10 : PAD.right)
  const plotH = H - PAD.top - PAD.bottom
  const x = (t) => PAD.left + (t1 === t0 ? plotW / 2 : ((t - t0) / (t1 - t0)) * plotW)
  const y = (v) => PAD.top + (1 - (v - lo) / (hi - lo)) * plotH

  const xy = series.map((p) => ({ x: x(p.t), y: y(p.price) }))
  const line = curve(xy)
  const floor = (PAD.top + plotH).toFixed(1)
  const area = xy.length > 1
    ? `${line} L${xy[xy.length - 1].x.toFixed(1)} ${floor} L${xy[0].x.toFixed(1)} ${floor} Z`
    : ''

  const lastY = y(last.price)
  const rows = bare
    ? `<line class="last-line" x1="${PAD.left}" y1="${lastY.toFixed(1)}" x2="${W - PAD.right}" y2="${lastY.toFixed(1)}"></line>
       <g class="last-tag"><rect x="${(W - PAD.right - tagW).toFixed(1)}" y="${(lastY - 10).toFixed(1)}" width="${tagW.toFixed(1)}" height="20" rx="3"></rect>
       <text x="${(W - PAD.right - tagW / 2).toFixed(1)}" y="${lastY.toFixed(1)}" font-size="11" text-anchor="middle" dominant-baseline="central">${esc(tag)}</text></g>`
    : [0, 0.25, 0.5, 0.75, 1].map((f) => {
        const v = hi - f * (hi - lo)
        const yy = (PAD.top + f * plotH).toFixed(1)
        return `<line class="grid" x1="${PAD.left}" y1="${yy}" x2="${PAD.left + plotW}" y2="${yy}"></line>
            <text class="tick" x="${PAD.left + plotW + 6}" y="${yy}" font-size="${tick}" dominant-baseline="middle">${esc(priceLabel(v, 3))}</text>`
      }).join('')

  const when = (t) => new Date(t * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const move = points.length > 1 ? (last.price / points[0].price - 1) * 100 : 0
  const trades = tradeCount ? `${tradeCount} trade${tradeCount > 1 ? 's' : ''}` : `no trade in ${chartRange === '1h' ? 'the last hour' : 'the last 24 hours'}`
  const summary = `<span class="now">
      <b id="c-price">${esc(priceLabel(last.price))} ${esc(coin.quoteSymbol)}</b>
      <span class="usd" id="c-usd">${usd ? `$${esc(priceLabel(last.price * usd))}` : ''}</span>
      <span class="move" id="c-move">${move >= 0 ? '+' : ''}${move.toFixed(1)}% · ${trades}</span>
    </span>`

  paint(`<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Price of ${esc(coin.symbol ?? 'this coin')} in ${esc(coin.quoteSymbol)}, ${tradeCount} trades">
      ${rows}
      ${area ? `<path class="area" d="${area}"></path>` : ''}
      <path class="line" d="${line}" vector-effect="non-scaling-stroke"></path>
      <circle class="dot" cx="${xy[xy.length - 1].x.toFixed(1)}" cy="${xy[xy.length - 1].y.toFixed(1)}" r="3.5"></circle>
      <g class="cross" hidden>
        <line y1="${PAD.top}" y2="${(PAD.top + plotH).toFixed(1)}"></line>
        <circle r="4"></circle>
      </g>
      <rect class="hit" x="${PAD.left}" y="${PAD.top}" width="${plotW}" height="${plotH}" fill="transparent"></rect>
      ${bare ? '' : `<text class="tick" x="${PAD.left}" y="${H - 4}" font-size="${tick}">${esc(when(t0))}</text>
      <text class="tick" x="${PAD.left + plotW}" y="${H - 4}" font-size="${tick}" text-anchor="end">${esc(when(t1))}</text>`}
    </svg>`, summary)

  // Reading the chart by pointing at it. The header is the readout: the price, its
  // dollar value and the change all move to whatever moment is under the cursor,
  // and let go of it again when the pointer leaves.
  const svg = box.querySelector('svg')
  const cross = svg.querySelector('.cross')
  const crossLine = cross.querySelector('line')
  const crossDot = cross.querySelector('circle')
  const priceEl = box.querySelector('#c-price')
  const usdEl = box.querySelector('#c-usd')
  const moveEl = box.querySelector('#c-move')
  const base = points[0].price

  const readout = (price, at) => {
    const change = base ? (price / base - 1) * 100 : 0
    priceEl.textContent = `${priceLabel(price)} ${coin.quoteSymbol}`
    usdEl.textContent = usd ? `$${priceLabel(price * usd)}` : ''
    moveEl.textContent = `${change >= 0 ? '+' : ''}${change.toFixed(1)}% · ${at ?? trades}`
  }

  svg.addEventListener('pointermove', (e) => {
    const rect = svg.getBoundingClientRect()
    if (!rect.width) return
    const vx = ((e.clientX - rect.left) / rect.width) * W
    let index = 0
    for (let k = 1; k < xy.length; k++) {
      if (Math.abs(xy[k].x - vx) < Math.abs(xy[index].x - vx)) index = k
    }
    const point = series[index]
    crossLine.setAttribute('x1', xy[index].x.toFixed(1))
    crossLine.setAttribute('x2', xy[index].x.toFixed(1))
    crossDot.setAttribute('cx', xy[index].x.toFixed(1))
    crossDot.setAttribute('cy', xy[index].y.toFixed(1))
    cross.hidden = false
    readout(point.price, when(point.t))
  })

  svg.addEventListener('pointerleave', () => {
    cross.hidden = true
    readout(last.price)
  })
}

/**
 * One panel for everything a coin has earned.
 *
 * The curve's fees and the graduated position's come from different programs and
 * different instructions, but both belong to the creator and both settle in the
 * quote token, so they are shown as one balance and claimed in one transaction —
 * the two instructions together measure 892 bytes against a 1232-byte cap. Where
 * the balance came from is still named underneath, because someone reconciling
 * this against a block explorer has to be able to find both halves.
 *
 * Everyone sees the figures: they are on chain, and a launchpad that published
 * creators' fees only to the creators would be choosing which truths to tell. Only
 * the creator gets a button — the claim is signed by the position's owner and
 * nobody else can move it.
 */
// Each call to paintFees is a run; only the latest one may paint. The panel is drawn once
// from the pool and again when the fee report lands, and the first draw, still waiting on
// its own reads, could land last and wipe the report's split off the panel.
let feesRun = 0
function paintFees(coin, state, api) {
  const run = ++feesRun
  const box = $('#creator-fees')
  const price = coin.quoteUsdPrice ?? 0
  const report = feesByMint.get(coin.baseMint)
  const curve = api.creatorFees(state)

  // Looked up by the position's owner, not by whoever happens to be connected. Reading
  // it through the visitor's own wallet hid the graduated half from everyone except
  // the creator, and showed nothing at all to someone browsing signed out. A shared
  // coin's position was minted to its vault, which was the pool's creator when it
  // migrated.
  const position = state.isMigrated
    ? api.graduatedFees(state, coin.vault ?? coin.creator).catch((e) => {
        console.error('graduated fees unavailable:', e.message)
        return null
      })
    : Promise.resolve(null)
  // A shared coin's curve and position hold the creator's fees and the holders'
  // together, so neither figure is the creator's. The vault splits both.
  // Whoever the creator's part is paid to: the launcher, unless they named a fee
  // wallet at launch, in which case the vault has that wallet in the creator's slot.
  const earner = coin.feeWallet ?? coin.creator
  const shared = position
    .then((lp) => api.vaultFees(state, { vault: coin.vault, creator: earner, lp }))
    .catch((e) => {
      console.error('vault fees unavailable:', e.message)
      return null
    })

  const render = async () => {
    const lp = await position
    const vf = await shared
    if (run !== feesRun || !box?.isConnected) return
    const mine = session?.address === earner
    const c = vf
      ? {
          pending: vf.creator.pending,
          claimed: vf.creator.claimed,
          lifetime: vf.totalShare ? (curve.lifetime * vf.creator.share) / vf.totalShare : 0,
        }
      : curve

    // Read off the pool rather than assumed. On every pool migrated so far the base is
    // token A and the quote token B, whatever order their mints sort in, and fees are
    // collected in the quote only — but that is an observation, not a guarantee.
    // A shared coin's position is already inside the vault's figures, split; adding it
    // here as well would hand the holders' part to the creator a second time.
    const own = vf ? null : lp
    const quoteIsB = !own || coin.quoteMint === own.tokenB
    const lpQuote = own ? (quoteIsB ? own.feeB : own.feeA) : 0
    const lpBase = own ? (quoteIsB ? own.feeA : own.feeB) : 0
    const lpClaimed = own ? (quoteIsB ? own.claimedB : own.claimedA) : 0

    const unclaimed = c.pending + lpQuote
    const claimed = c.claimed + lpClaimed

    if (!report && !c.lifetime && !unclaimed && !claimed && !vf?.holders.pending) { box.innerHTML = ''; return }

    const split = report
      ? (() => {
          // Summed from the two figures as displayed, at their precision: the report
          // has generated equal to creator plus DAO exactly, and three independent
          // roundings can still leave the column visibly out.
          const creatorUsd = report.creator * price
          // The report's price, like the DAO's figure, so the three add up to generated.
          const holdersUsd = report.holdersUsd ?? 0
          const money = usdGroup([creatorUsd, report.lfownUsd, ...presentShare(holdersUsd)])
          return `<dl class="fee-split">
           <div><dt>Total</dt><dd>${money.show(money.round(creatorUsd) + money.round(holdersUsd) + money.round(report.lfownUsd))}</dd></div>
           <div><dt>To the creator</dt><dd>${money.show(creatorUsd)}</dd></div>
           ${holdersUsd ? `<div><dt>To holders</dt><dd>${money.show(holdersUsd)}</dd></div>` : ''}
           <div><dt>To the LFOWN DAO</dt><dd>${money.show(report.lfownUsd)}</dd></div>
         </dl>`
        })()
      : ''

    const sources = [
      c.pending ? `${fmt(c.pending, 4)} on the curve` : '',
      lpQuote ? `${fmt(lpQuote, 4)} since graduation` : '',
    ].filter(Boolean)

    const lines = []
    if (sources.length > 1) lines.push(sources.join(' · '))
    if (lpBase) lines.push(`plus ${fmt(lpBase, 4)} ${esc(coin.symbol)} from the graduated pool`)

    box.innerHTML = `
      <div class="creator-box">
        <div class="lab">Fees</div>
        ${split}
        <div class="phase">
          <div class="lab">The creator's share</div>
          <div class="amount">${fmt(unclaimed, 4)} ${esc(coin.quoteSymbol)}
            <span class="sub">${usd(unclaimed * price)} unclaimed</span></div>
          ${lines.length ? `<div class="claimed">${lines.join('<br>')}</div>` : ''}
          ${mine ? `<button class="btn" id="claim-all" ${unclaimed || lpBase ? '' : 'disabled'}>Claim</button>` : ''}
        </div>
        <p class="hint" id="claim-status"></p>
      </div>`

    wire('#claim-all', () => api.buildClaimAll(state, { creator: session.address, lp, vault: coin.vault }))
  }

  const wire = (sel, build) => {
    const btn = $(sel)
    if (!btn) return
    btn.addEventListener('click', async () => {
      btn.disabled = true
      const status = $('#claim-status')
      try {
        status.textContent = 'Building the claim…'
        const tx = await build()
        status.textContent = 'Waiting for your signature…'
        const signature = await session.signAndSend(tx, api.connection)
        status.innerHTML = `Claimed — <a href="https://solscan.io/tx/${esc(signature)}" target="_blank" rel="noopener">${esc(signature.slice(0, 8))}…</a>`
        setTimeout(() => window.__refreshCoinStats?.(), 2500)
      } catch (e) {
        status.innerHTML = `<span class="warn-text">${esc(explain(e, 'claim'))}</span>`
        btn.disabled = false
      }
    })
  }

  render()
  onSession('fees', render)
}


// ── routing ──────────────────────────────────────────────────────────────────
function route() {
  // The list is the home page; a coin keeps its /coins/<mint> address.
  const mint = location.pathname.startsWith('/coins/') ? location.pathname.slice('/coins/'.length).replace(/\/$/, '') : ''
  if (mint) renderCoin(mint)
  else renderList()
}
document.addEventListener('click', (e) => {
  // Coin links, and the way back to the list from inside the page, stay in the app.
  const a = e.target.closest('a[href^="/coins/"], #view a[href="/"]')
  if (!a || e.metaKey || e.ctrlKey) return
  e.preventDefault()
  history.pushState({}, '', a.getAttribute('href'))
  route()
})
window.addEventListener('popstate', route)

paintConnect()

/**
 * Wallets register a beat after the page loads, so give them one before asking.
 * A refresh should not cost a reconnection.
 */
async function restoreSession() {
  for (let wait = 0; wait < 8 && !available().length; wait++) {
    await new Promise((r) => setTimeout(r, 250))
  }
  const resumed = await reconnect().catch(() => null)
  if (!resumed) return
  session = resumed
  paintConnect()
  sessionChanged()
}
restoreSession()

route()
