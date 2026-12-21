// LFOwn — the Worker. Serves the static site, the launch app, and a small API.
//
// The Helius key lives here and only here: the browser talks to /api/rpc, never
// to Helius directly, so the key is never shipped in client code.

import { buildRegistry, exitCost } from './lib/registry.mjs'
import { EXIT_SIZES, JUP, TIERS, MIN_TREASURY_USD, FEES, EXTRA_QUOTES, tokenDecimals, tokenUnit, tokenProgramOf, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, USDC as USDC_MINT } from './lib/config.mjs'
import { listLaunches, describeLaunch, launchEntry, refreshLaunches } from './lib/launches.mjs'
import { pendingPartnerFees } from './lib/fees.mjs'
import { lpPositions, buildLpClaim } from './lib/lp-fees.mjs'
import { feeReport } from './lib/fee-report.mjs'
import { readyToGraduate, graduate } from './lib/graduate.mjs'
import { sendAndConfirm } from './lib/confirm.mjs'
import { tradeHistory, ammLeg } from './lib/chart.mjs'
import * as telegram from './lib/telegram.mjs'
import * as x from './lib/x.mjs'
import { PUMP, pumpCandidates, launchUrl } from './lib/pumps.mjs'
import * as random from './lib/random-token.mjs'

// The filter is part of the key: change the floor and yesterday's catalogue stops
// being served, without anyone having to remember to bump a version.
const CATALOGUE_KEY = `catalogue:v5:t${MIN_TREASURY_USD}`
// Bump these whenever the shape of what they hold changes. A deploy does not clear
// KV, so without a bump the old payload keeps being served until it expires — which
// is how a fix can ship and appear not to work for the next ten minutes.
const LAUNCHES_KEY = 'launches:v2'
// The list lives a day and is served for as long as it exists; past this age a
// request also pushes a rebuild behind its response. Nothing deletes it any more.
// A route that let anyone drop it let anyone make the next twenty visitors each pay
// for a full rebuild, and a rebuild is one program scan per config.
const LAUNCHES_FRESH = 15 * 60_000
/** How often the list looks for pools it does not know, one getProgramAccounts per config. */
const LAUNCHES_DISCOVER = 60 * 60_000
const LAUNCHES_TTL = 86_400
// v4: "generated" no longer counts Meteora's cut, so a stored v3 report holds the
// same fields with different meanings — which is exactly what a bump is for.
// v5: every row now carries the wallet that launched it. A deploy does not clear KV,
// so without a bump the leaderboard would have read a day of rows with no wallet on
// them and shown nothing at all.
// v6: `creator` became the creator's own share, with the rest of a sharing creator's
// half in `holders`. A v5 report would read as if nobody had ever shared.
const FEES_KEY = 'fees:v6'
// How old the fee report may be before a request also triggers a rebuild behind it.
// The stored copy outlives this by a long way, so an expiry never lands on a visitor.
// Five minutes, not one: every page asks for the report, and each rebuild re-reads every
// graduated pool's positions with a getProgramAccounts.
const FEES_FRESH = 5 * 60_000
// v3: one descriptor became a list of legs, so a graduated coin keeps a chart. The
// entry holds a shape, not just a value, so changing what is in it means changing
// the key — a stale descriptor silently produced empty charts the last time.
// v4: each point names its trader, for the growth feed (src/lib/growth.mjs).
const CHART_KEY = (mint) => `chart:v4:${mint}`
// A chart nobody has opened for a month is built again the next time someone does.
// Without an expiry, every mint ever asked about stayed in KV for good.
const CHART_TTL = 30 * 86_400
// Which coins the Telegram group has already heard about, so a restart or a cache
// rebuild does not replay the whole catalogue into the chat.
// v2: one record per channel. A coin can reach Telegram and fail on X, and a single
// shared list could only ever be wrong one way or the other — either X never retries
// or Telegram posts twice. Migrated on read, so nothing is re-announced on deploy.
const ANNOUNCED_KEY = 'announced:v2'
const ANNOUNCED_KEY_V1 = 'announced:v1'
// A chart just rebuilt is not rebuilt again for a page view a second later. Short,
// because the redraw after someone's own trade has to be able to show it.
const CHART_COOLDOWN = 10_000
// How long an answer that cannot change is remembered, at the edge and in KV: a
// mint with no pool, a pool on somebody else's config. Each costs a program scan to
// work out, and remembering it means the same question is paid for once.
const MISS_TTL = 300
// The two schedules, spelled exactly as wrangler.jsonc declares them: the worker
// tells them apart by string, so these are one half of a pair that has to move together.
const FEE_SWEEP = '0 * * * *'
const CATALOGUE = '*/10 * * * *'
const WATCH = '* * * * *'
const CATALOGUE_TTL = 15 * 60

/** Read-only methods the browser is allowed to proxy. Nothing that can spend. */
const RPC_ALLOWED = new Set([
  'getAccountInfo', 'getMultipleAccounts', 'getBalance', 'getTokenAccountBalance',
  'getTokenAccountsByOwner', 'getLatestBlockhash', 'getSignatureStatuses',
  'getMinimumBalanceForRentExemption', 'getSlot', 'simulateTransaction',
  'sendTransaction', 'getTransaction', 'getFeeForMessage',
  'getEpochInfo', 'getBlockHeight', 'getVersion', 'getTokenSupply',
  'getRecentPrioritizationFees', 'isBlockhashValid', 'getGenesisHash',
])
// One request may carry a JSON-RPC batch, and without a ceiling one request could
// carry a thousand calls, every one of them billed to us. The pages send one call
// at a time — web3.js only batches getTransactions, which nothing here uses — so
// ten is headroom rather than a limit anyone will feel.
const RPC_MAX_BATCH = 10
const RPC_MAX_BODY = 64 * 1024

// The routes that cost something to answer: a program scan, a Jupiter quote, an
// object in the bucket. They share one per-address ceiling; the RPC proxy has its
// own, because a trade polls it every second while a signature lands.
const HEAVY = ['/api/chart', '/api/launch', '/api/exit', '/api/graduate', '/api/image', '/api/metadata', '/api/sponsor']

/**
 * The RPC proxy and the upload endpoints exist for this site's own pages. Nothing
 * here risks funds — the browser never sees a key and the proxy refuses the
 * expensive methods — but an open relay burns our RPC quota and fills our bucket
 * on someone else's whim. A cross-site browser cannot forge Origin; a script can,
 * so this is a speed bump and the per-address limits below are the fence.
 */
function sameOrigin(request, url, env) {
  const origin = request.headers.get('origin')
  if (!origin) return true // same-origin GETs and server-to-server calls send none
  const allowed = new Set([url.origin, env.PUBLIC_ORIGIN].filter(Boolean))
  if (env.PUBLIC_ORIGIN) allowed.add(env.PUBLIC_ORIGIN.replace('://', '://www.'))
  return allowed.has(origin)
}

/**
 * Per-address ceilings, enforced here so they hold even before the zone's WAF rule
 * is configured. They stop one script, not a botnet — the WAF rule on /api/* is the
 * layer above. A dev server without the bindings runs unlimited and says nothing
 * about it, which is what local work wants; a limiter that errors is treated the
 * same way, because a broken limiter should not take the site down with it.
 */
async function limited(limiter, request) {
  if (!limiter) return false
  const key = request.headers.get('cf-connecting-ip') ?? 'unknown'
  try {
    const { success } = await limiter.limit({ key })
    return !success
  } catch (e) {
    console.error(`rate limiter unavailable: ${e.message}`)
    return false
  }
}

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(init.headers ?? {}) },
  })

const tooMany = () => json({ error: 'too many requests from this address — slow down' }, { status: 429, headers: { 'retry-after': '60' } })

async function readCatalogue(env) {
  if (env.REGISTRY) {
    const cached = await env.REGISTRY.get(CATALOGUE_KEY, 'json')
    if (cached) return cached
  }
  return writeCatalogue(env, await buildCatalogue(env))
}

// The last catalogue built with MetaDAO up, kept without an expiry. When MetaDAO is
// down, this is what is served — with today's prices from Jupiter laid over it — rather
// than a list rebuilt from Jupiter alone, which knows no treasuries and no pools.
const CATALOGUE_LAST_KEY = `${CATALOGUE_KEY}:last`

/** A catalogue built without MetaDAO, laid over the last complete one if there is one. */
function overLastGood(degraded, last) {
  if (!last?.coins) return degraded
  const prices = new Map(degraded.coins.map((c) => [c.mint, c.usdPrice]))
  const coins = last.coins.map((c) => (prices.get(c.mint) > 0 ? { ...c, usdPrice: prices.get(c.mint) } : c))
  // A coin paired for the first time since the last good copy is still listed.
  const known = new Set(coins.map((c) => c.mint))
  for (const c of degraded.coins) if (!known.has(c.mint)) coins.push(c)
  return {
    ...last, coins, count: coins.length, updatedAt: degraded.updatedAt,
    degraded: true, metadaoError: degraded.metadaoError, lastGoodAt: last.updatedAt,
  }
}

/** 01Resolved's figures, kept in KV between reads (see resolvedData in registry.mjs). */
const RESOLVED_KEY = 'resolved:v1'

/**
 * The catalogue, with 01Resolved read through its KV copy, and every coin LFOwn has
 * paired memes with kept listed.
 */
async function buildCatalogue(env) {
  const resolvedCache = env.REGISTRY && {
    get: () => env.REGISTRY.get(RESOLVED_KEY, 'json'),
    set: (value) => env.REGISTRY.put(RESOLVED_KEY, JSON.stringify(value)),
  }
  const keep = new Set((await configKeyNames(env)).map((name) => name.split(':')[1]))
  return buildRegistry(env.HELIUS_RPC, { resolvedKey: env.RESOLVED_API_KEY, resolvedCache, keep })
}

/** Every config LFOwn ever opened, live and retired, as its KV key names. */
async function configKeyNames(env) {
  if (!env.REGISTRY) return []
  const names = []
  for (const prefix of ['config:', 'retired:']) {
    let cursor
    do {
      const page = await env.REGISTRY.list({ prefix, cursor })
      names.push(...page.keys.map((k) => k.name))
      cursor = page.list_complete ? undefined : page.cursor
    } while (cursor)
  }
  return names
}

/** Stores a freshly built catalogue and returns what was stored, which is what to serve. */
async function writeCatalogue(env, catalogue) {
  if (!env.REGISTRY) return catalogue
  let stored = catalogue
  if (catalogue.degraded) {
    stored = overLastGood(catalogue, await env.REGISTRY.get(CATALOGUE_LAST_KEY, 'json').catch(() => null))
  } else {
    await env.REGISTRY.put(CATALOGUE_LAST_KEY, JSON.stringify(catalogue))
  }
  // A stand-in is kept briefly: built while Jupiter was refusing too, it can be missing
  // coins, and the next try may well have MetaDAO back.
  await env.REGISTRY.put(CATALOGUE_KEY, JSON.stringify(stored), { expirationTtl: stored.degraded ? 300 : CATALOGUE_TTL * 4 })
  return stored
}

// Builds in progress in this isolate, by name. Requests that land together do not
// each start their own: the later ones get null and wait for the stored copy.
const inflight = new Map()

/**
 * Runs `build` unless it is already running, in which case the caller gets null and
 * serves what it has, or waits for the build to land in KV. Two layers because
 * neither is enough alone: KV cannot make the check-and-set atomic, so a burst of
 * requests in the same millisecond all found the lock free — and a map in memory is
 * only shared within one isolate. The lock expires on its own if a build dies.
 */
function withLock(env, name, build) {
  // Not handed the running build itself: that promise belongs to the request that
  // started it, and the runtime will not settle it for any other request once that
  // one has ended ("This promise was created by a request that has since ended" —
  // /api/launches and /api/fees, 21 Dec 2026). The caller waits for KV instead.
  if (inflight.has(name)) return Promise.resolve(null)
  const run = (async () => {
    if (!env.REGISTRY) return build()
    const key = `rebuilding:${name}`
    if (await env.REGISTRY.get(key)) return null
    await env.REGISTRY.put(key, String(Date.now()), { expirationTtl: 120 })
    try {
      return await build()
    } finally {
      await env.REGISTRY.delete(key).catch(() => {})
    }
  })()
  inflight.set(name, run)
  return run.finally(() => inflight.delete(name))
}

/** Waits for somebody else's rebuild to land in KV, for a while. */
async function waitForKey(env, key, ms) {
  if (!env.REGISTRY) return null
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000))
    const value = await env.REGISTRY.get(key, 'json')
    if (value) return value
  }
  return null
}

/**
 * Brings the stored list up to date: a full rebuild once an hour (or with nothing stored),
 * otherwise only the known pools re-read in a batch or two. The full rebuild is one
 * getProgramAccounts per config, and it ran every ten minutes for coins that, launched
 * from these pages, are added the moment they confirm.
 */
function freshenLaunches(env) {
  return withLock(env, 'launches', async () => {
    const cached = env.REGISTRY ? await env.REGISTRY.get(LAUNCHES_KEY, 'json') : null
    if (!cached?.launches || Date.now() - Date.parse(cached.discoveredAt ?? '') > LAUNCHES_DISCOVER) {
      const fresh = await collectLaunches(env)
      if (env.REGISTRY) await env.REGISTRY.put(LAUNCHES_KEY, JSON.stringify(fresh), { expirationTtl: LAUNCHES_TTL })
      return fresh
    }
    const [{ Connection, PublicKey }, { DynamicBondingCurveClient }] = await Promise.all([
      import('@solana/web3.js'), import('@meteora-ag/dynamic-bonding-curve-sdk'),
    ])
    const client = new DynamicBondingCurveClient(new Connection(env.HELIUS_RPC, 'confirmed'), 'confirmed')
    const { coins } = await readCatalogue(env)
    await refreshLaunches(client, PublicKey, cached.launches, new Map(coins.map((c) => [c.mint, c.usdPrice])))
    const fresh = { ...cached, updatedAt: new Date().toISOString(), count: cached.launches.length }
    if (env.REGISTRY) await env.REGISTRY.put(LAUNCHES_KEY, JSON.stringify(fresh), { expirationTtl: LAUNCHES_TTL })
    return fresh
  })
}

/** Rebuilds the launches list and stores it — unless another request already is. */
function rebuildLaunches(env) {
  return withLock(env, 'launches', async () => {
    const fresh = await collectLaunches(env)
    if (env.REGISTRY) await env.REGISTRY.put(LAUNCHES_KEY, JSON.stringify(fresh), { expirationTtl: LAUNCHES_TTL })
    return fresh
  })
}

const EMPTY_LAUNCHES = () => ({ updatedAt: new Date().toISOString(), count: 0, launches: [], pending: true })

/**
 * The launches list: served from KV, rebuilt behind the response once it is old,
 * and built in the open only when there is nothing stored at all — by one request,
 * while the others wait for that copy rather than each starting their own.
 */
async function readLaunches(env, ctx) {
  const cached = env.REGISTRY ? await env.REGISTRY.get(LAUNCHES_KEY, 'json') : null
  if (cached) {
    if (ctx && Date.now() - Date.parse(cached.updatedAt ?? '') > LAUNCHES_FRESH) {
      ctx.waitUntil(freshenLaunches(env).catch((e) => console.error('launches refresh failed:', e.message)))
    }
    return cached
  }
  console.log('launches: nothing stored, rebuilding the list')
  const built = await rebuildLaunches(env)
  if (built) return built
  return (await waitForKey(env, LAUNCHES_KEY, 25_000)) ?? EMPTY_LAUNCHES()
}

/** Adds a coin the list has not heard of, or updates one it has, without a rebuild. */
async function patchLaunches(env, mint, patch) {
  if (!env.REGISTRY) return
  const known = await env.REGISTRY.get(LAUNCHES_KEY, 'json')
  if (!known?.launches) return
  const entry = known.launches.find((l) => l.baseMint === mint)
  if (entry) Object.assign(entry, patch)
  else known.launches.unshift(patch) // newest first, which is how the list is sorted
  known.count = known.launches.length
  await env.REGISTRY.put(LAUNCHES_KEY, JSON.stringify(known), { expirationTtl: LAUNCHES_TTL })
}

async function handleApi(url, request, env, ctx) {
  const path = url.pathname

  if (path === '/api/rpc') {
    if (await limited(env.RPC_LIMITER, request)) return tooMany()
  } else if (path === '/api/event') {
    if (await limited(env.EVENT_LIMITER, request)) return new Response(null, { status: 204 })
  } else if (path.startsWith('/api/chat/')) {
    // Reading a room and opening its socket; what a socket sends is limited by the room.
    if (await limited(env.EVENT_LIMITER, request)) return tooMany()
  } else if (path.startsWith('/api/random/')) {
    // Every call here runs a model. Its own ceiling, well under the heavy routes'.
    if (await limited(env.RANDOM_LIMITER, request)) return tooMany()
  } else if (HEAVY.some((p) => path === p || path.startsWith(`${p}/`))) {
    if (await limited(env.HEAVY_LIMITER, request)) return tooMany()
  }

  if (path.startsWith('/api/chat/')) {
    const { handleChat } = await import('./chat.mjs')
    return handleChat(url, request, env)
  }

  // The catalogue of ownership coins usable as a quote asset. Nothing is filtered
  // out for being thin — the exit cost is published instead.
  // LFOWN's operating figures in 01Resolved's growth-feed format (src/lib/growth.mjs).
  // Fetched by them every hour; the days in it change once a day.
  if (path === '/api/growth/lfown.json') {
    const { feed } = await import('./lib/growth.mjs')
    const record = (await env.REGISTRY?.get(GROWTH_KEY, 'json')) ?? {}
    const body = feed(record)
    if (!body) return json({ error: 'the first day has not been computed yet' }, { status: 503, headers: { 'retry-after': '3600' } })
    return json(body, { headers: { 'cache-control': 'public, max-age=600', 'access-control-allow-origin': '*' } })
  }

  if (path === '/api/quote-assets') {
    const catalogue = await readCatalogue(env)
    return json(catalogue, {
      headers: { 'cache-control': `public, max-age=60, s-maxage=${CATALOGUE_TTL}` },
    })
  }

  // What a holder really gets selling `usd` worth of this coin into USDC, right now.
  if (path.startsWith('/api/exit/')) {
    const mint = path.slice('/api/exit/'.length)
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return json({ error: 'bad mint' }, { status: 400 })

    // Sizes are whatever the caller asks for, within reason: as many as the defaults,
    // whole dollars, no duplicates. Each one is a Jupiter quote, and an unbounded
    // list was an unbounded number of them from a single request.
    const asked = (url.searchParams.get('usd') ?? '').split(',').map(Number)
      .filter((n) => Number.isFinite(n) && n >= 1)
      .map((n) => Math.min(Math.round(n), 10_000_000))
    const sizes = [...new Set(asked.length ? asked : EXIT_SIZES)].slice(0, EXIT_SIZES.length)

    // Keyed on the sizes as normalised, so two spellings of one request share an answer.
    const cache = caches.default
    const cacheKey = new Request(`${url.origin}/api/exit/${mint}?usd=${sizes.join(',')}`, { method: 'GET' })
    const hit = await cache.match(cacheKey)
    if (hit) return hit

    const { coins } = await readCatalogue(env)
    const coin = coins.find((c) => c.mint === mint)
    if (!coin) return json({ error: 'not an ownership coin' }, { status: 404 })

    const exits = await Promise.all(sizes.map((usd) => exitCost(mint, coin.usdPrice, usd)))

    const res = json({ mint, symbol: coin.symbol, usdPrice: coin.usdPrice, exits },
      { headers: { 'cache-control': 'public, max-age=60' } })
    ctx.waitUntil(cache.put(cacheKey, res.clone()))
    return res
  }

  // Every coin launched on our configs, read from chain.
  if (path === '/api/launches') {
    const list = await readLaunches(env, ctx)
    return json(list, { headers: { 'cache-control': list.pending ? 'no-store' : 'public, max-age=30' } })
  }

  // What every coin has earned, for whom. Public on purpose: these numbers are on
  // chain anyway, and a launchpad that hides its own take has no business showing
  // creators theirs.
  // Served from cache even when the cache is old, with the rebuild pushed behind the
  // response. This report walks every pool and every graduated position and takes
  // about seven seconds; with a one-minute life, somebody paid those seven seconds
  // every single minute, and on a coin page that wait came before anything was drawn.
  // What holders have been paid, from the holder pot's own history. See src/lib/rewards.mjs.
  if (path === '/api/rewards') {
    return json(await readCached(env, ctx, 'rewards', REWARDS_FRESH, buildRewards), { headers: { 'cache-control': 'public, max-age=60' } })
  }
  // The $LFOWN page: the token, and what the DAO treasury holds.
  if (path === '/api/lfown') {
    return json(await readCached(env, ctx, 'lfown', LFOWN_FRESH, buildLfown), { headers: { 'cache-control': 'public, max-age=60' } })
  }

  if (path === '/api/fees') {
    const report = await readFeeReport(env, ctx)
    return json(report, { headers: { 'cache-control': report.pending ? 'no-store' : 'public, max-age=30' } })
  }

  // One coin, read from chain rather than from the catalogue: a launch that
  // confirmed a second ago has to open, and the cached list is up to ten minutes old.
  if (path.startsWith('/api/launch/')) {
    const mint = path.slice('/api/launch/'.length)
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return json({ error: 'bad mint' }, { status: 400 })

    const cache = caches.default
    const cacheKey = new Request(`${url.origin}${path}`, { method: 'GET' })
    const hit = await cache.match(cacheKey)
    if (hit) return hit

    // A coin the list already knows is answered from the list; the chain is for the
    // ones it has not caught up with.
    const listed = (await env.REGISTRY?.get(LAUNCHES_KEY, 'json'))?.launches?.find((l) => l.baseMint === mint)
    if (listed) return json(listed, { headers: { 'cache-control': 'public, max-age=15' } })

    const [{ Connection, PublicKey }, { DynamicBondingCurveClient }] = await Promise.all([
      import('@solana/web3.js'),
      import('@meteora-ag/dynamic-bonding-curve-sdk'),
    ])
    const connection = new Connection(env.HELIUS_RPC, 'confirmed')
    const client = new DynamicBondingCurveClient(connection, 'confirmed')
    const { coins } = await readCatalogue(env)

    // This lookup is a getProgramAccounts: trivial to ask for, expensive to answer.
    // A miss is remembered at the edge, not only by the browser that asked: a stream
    // of made-up mints from a script used to cost one scan each, whatever the
    // response said about caching.
    const launch = await describeLaunch(client, connection, PublicKey, mint, coins).catch(() => null)
    const res = launch
      ? json(launch, { headers: { 'cache-control': 'public, max-age=15' } })
      : json({ error: 'no pool for this mint' }, { status: 404, headers: { 'cache-control': `public, max-age=${MISS_TTL}` } })
    ctx.waitUntil(cache.put(cacheKey, res.clone()))
    return res
  }

  // The price history of one coin. Built once from every trade the pool has seen,
  // then extended: the stored `newest` signature is where the next fetch starts, so
  // only the first build of a busy coin is expensive.
  if (path.startsWith('/api/chart/')) {
    const mint = path.slice('/api/chart/'.length)
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return json({ error: 'bad mint' }, { status: 400 })

    const cache = caches.default
    const cacheKey = new Request(`${url.origin}${path}`, { method: 'GET' })
    const hit = await cache.match(cacheKey)
    if (hit) return hit

    const chart = await chartFor(env, mint)
    if (!chart.denied) return json(chart, { headers: { 'cache-control': 'public, max-age=15' } })
    const res = json(chart, { status: 404, headers: { 'cache-control': `public, max-age=${MISS_TTL}` } })
    ctx.waitUntil(cache.put(cacheKey, res.clone()))
    return res
  }

  // Which DBC configs a creator can launch against. LFOwn opens one per coin per
  // tier with `scripts/create-config.mjs`, then publishes them here. The graduation
  // threshold lives in the config, which is why the raise is a tier and not a field.
  if (path.startsWith('/api/config/')) {
    const mint = path.slice('/api/config/'.length)
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return json({ error: 'bad mint' }, { status: 400 })

    const entries = await Promise.all(
      TIERS.map(async (t) => [t.id, env.REGISTRY ? await env.REGISTRY.get(`config:${mint}:${t.id}`) : null])
    )
    const configs = {}
    for (const [id, value] of entries) {
      configs[id] = value ? JSON.parse(value) : null // { config, threshold, feeBps, creatorSharePct, openedAt }
    }
    return json({ mint, configs }, { headers: { 'cache-control': 'public, max-age=300' } })
  }

  // Token images. Kept on our own bucket rather than asking a creator to go find
  // hosting, and served back from a URL that will still resolve in a year.
  if (path === '/api/image' && request.method === 'POST') {
    if (!sameOrigin(request, url, env)) return json({ error: 'cross-site requests are not accepted here' }, { status: 403 })
    if (!env.IMAGES) {
      return json({ error: 'image hosting is not configured yet — paste a URL instead' }, { status: 501 })
    }
    const type = request.headers.get('content-type') ?? ''
    if (!/^image\/(png|jpeg|webp|gif)$/.test(type)) {
      return json({ error: 'png, jpeg, webp or gif only' }, { status: 415 })
    }
    const body = await request.arrayBuffer()
    if (body.byteLength > 2 * 1024 * 1024) return json({ error: 'keep it under 2 MB' }, { status: 413 })

    const ext = type.split('/')[1].replace('jpeg', 'jpg')
    const key = `${crypto.randomUUID()}.${ext}`
    await env.IMAGES.put(key, body, { httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000, immutable' } })
    return json({ url: `${env.PUBLIC_ORIGIN || url.origin}/i/${key}` })
  }

  // The launch page's Random button: an idea first, its picture second. See
  // src/lib/random-token.mjs for why the picture is asked for by id.
  if (path === '/api/random/idea' && request.method === 'POST') {
    if (!sameOrigin(request, url, env)) return json({ error: 'cross-site requests are not accepted here' }, { status: 403 })
    if (!env.AI) return json({ error: 'random coins are not available here' }, { status: 501 })
    if (!(await random.takeFromCap(env.REGISTRY))) {
      return json({ error: 'The random generator has had a busy day. Try again tomorrow, or name your own.' }, { status: 429 })
    }
    let idea = null
    for (let attempt = 0; attempt < 2 && !idea; attempt++) {
      idea = await random.writeIdea(env.AI).catch((e) => {
        console.error(`random idea failed: ${e.message}`)
        return null
      })
    }
    if (!idea) return json({ error: 'No idea came back this time. Press it again.' }, { status: 502 })
    const id = crypto.randomUUID()
    await env.REGISTRY?.put(random.ideaKey(id), JSON.stringify(idea), { expirationTtl: random.IDEA_TTL })
    return json({ id, name: idea.ticker, symbol: idea.ticker, description: idea.description })
  }

  if (path === '/api/random/image' && request.method === 'POST') {
    if (!sameOrigin(request, url, env)) return json({ error: 'cross-site requests are not accepted here' }, { status: 403 })
    if (!env.AI || !env.IMAGES || !env.REGISTRY) return json({ error: 'random images are not available here' }, { status: 501 })
    const body = await request.json().catch(() => null)
    const id = String(body?.id ?? '')
    const idea = /^[0-9a-f-]{36}$/.test(id) ? await env.REGISTRY.get(random.ideaKey(id), 'json') : null
    if (!idea) return json({ error: 'that idea has expired — press Random again' }, { status: 404 })
    // One picture per idea: deleted before drawing, so the same id cannot be replayed
    // into a stream of free images.
    await env.REGISTRY.delete(random.ideaKey(id))
    let drawn
    try {
      drawn = await random.drawIdea(env.AI, idea.image)
    } catch (e) {
      console.error(`random image failed: ${e.message}`)
      return json({ error: 'The picture did not come out. Upload your own, or press Random again.' }, { status: 502 })
    }
    const key = `${crypto.randomUUID()}.${drawn.type.split('/')[1].replace('jpeg', 'jpg')}`
    await env.IMAGES.put(key, drawn.bytes, { httpMetadata: { contentType: drawn.type, cacheControl: 'public, max-age=31536000, immutable' } })
    return json({ url: `${env.PUBLIC_ORIGIN || url.origin}/i/${key}` })
  }

  // Token metadata. The on-chain `uri` must point at a JSON document, not at the
  // image itself — wallets fetch it and read `image` out of it.
  if (path === '/api/metadata' && request.method === 'POST') {
    if (!sameOrigin(request, url, env)) return json({ error: 'cross-site requests are not accepted here' }, { status: 403 })
    if (!env.IMAGES) return json({ error: 'metadata hosting is not configured' }, { status: 501 })
    const body = await request.json().catch(() => null)
    if (!body?.name || !body?.symbol) return json({ error: 'name and symbol are required' }, { status: 400 })

    const metadata = {
      name: String(body.name).slice(0, 32),
      symbol: String(body.symbol).slice(0, 10),
      description: String(body.description ?? '').slice(0, 500),
      // Links are http(s) or nothing. A `javascript:` image would be every wallet's
      // and every card's problem to filter, and it should not have to be.
      image: httpUrl(body.image),
      external_url: httpUrl(body.website),
      extensions: { twitter: String(body.twitter ?? '').slice(0, 100) },
    }
    // The uri is written on-chain and never changes. Pinning it to the public origin
    // keeps a launch made from a dev server from carrying a dead link forever.
    const origin = env.PUBLIC_ORIGIN || url.origin
    // This used to drop the cached launches list so the new coin would show up
    // sooner. Anyone could post here, so anyone could drop it, and every visitor
    // after them paid for the rebuild. The coin is added to the list instead, once
    // its pool exists — see crankOne, which the launch page calls after confirmation.

    const key = `${crypto.randomUUID()}.json`
    await env.IMAGES.put(key, JSON.stringify(metadata), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'public, max-age=31536000, immutable' },
    })
    return json({ uri: `${origin}/i/${key}`, ephemeral: !env.PUBLIC_ORIGIN && url.hostname === 'localhost' })
  }

  // Signing happens in the browser; this only relays reads and the send itself.
  // A curve that fills is stuck until someone cranks it, and ten minutes is a long
  // time to stare at a full bar. The trade that filled it can say so immediately.
  // This is a hint, not an instruction: every claim in it is checked against chain
  // before a lamport is spent, so the worst a caller can do is make us read.
  // The launch funnel: which step people reach, per day and per kind of device. See
  // src/app/track.js. Answers 204 whatever happens: a page must never wait on this.
  if (path === '/api/event' && request.method === 'POST') {
    if (!sameOrigin(request, url, env)) return new Response(null, { status: 204 })
    const body = await request.json().catch(() => null)
    const event = String(body?.e ?? '')
    if (FUNNEL_EVENTS.includes(event) && env.REGISTRY) {
      ctx.waitUntil(countEvent(env, event, body?.d === 'mobile' ? 'mobile' : 'desktop').catch((e) => console.error(`event ${event}: ${e.message}`)))
    }
    return new Response(null, { status: 204 })
  }
  if (path === '/api/funnel' && request.method === 'GET') {
    const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days')) || 7))
    return json(await readFunnel(env, days), { headers: { 'cache-control': 'public, max-age=60' } })
  }

  // Launches LFOwn pays for. See src/lib/sponsor.mjs for what the sponsor will sign.
  if (path === '/api/sponsor' && request.method === 'GET') {
    return json(await sponsorStatus(env, url.searchParams.get('wallet'), request.headers.get('CF-Connecting-IP')), { headers: { 'cache-control': 'no-store' } })
  }
  if (path === '/api/sponsor/launch' && request.method === 'POST') {
    if (!sameOrigin(request, url, env)) return json({ error: 'cross-site requests are not accepted here' }, { status: 403 })
    const body = await request.json().catch(() => null)
    try {
      return json(await sponsorLaunch(env, body?.transactions, request.headers.get('CF-Connecting-IP')))
    } catch (e) {
      const status = e.status ?? 502
      if (status >= 500) console.error(`sponsored launch failed: ${e.message}`)
      return json({ error: e.message, landed: e.landed ?? [] }, { status })
    }
  }

  if (path === '/api/graduate' && request.method === 'POST') {
    if (!sameOrigin(request, url, env)) return json({ error: 'cross-site requests are not accepted here' }, { status: 403 })
    const { mint } = (await request.json().catch(() => ({}))) ?? {}
    if (typeof mint !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
      return json({ error: 'a base mint is required' }, { status: 400 })
    }

    // Two answers cannot change — a mint with no pool does not get one later, and a
    // pool's config is immutable — so they are kept rather than looked up again.
    // Each is a program scan to reach. "No pool" is kept for less: the launch page
    // waits for its transaction to confirm before asking, but an RPC node that lags
    // a second behind should not hide a real launch for five minutes.
    const cache = caches.default
    const cacheKey = new Request(`${url.origin}/api/graduate/${mint}`, { method: 'GET' })
    const hit = await cache.match(cacheKey)
    if (hit) return hit

    const result = await crankOne(env, mint)
    const keep = { 'no pool for that mint': 60, 'not a pool LFOWN opened': MISS_TTL }[result.reason]
    if (keep) ctx.waitUntil(cache.put(cacheKey, json(result, { headers: { 'cache-control': `public, max-age=${keep}` } })))
    return json(result)
  }

  if (path === '/api/rpc' && request.method === 'POST') {
    if (!sameOrigin(request, url, env)) return json({ error: 'cross-site requests are not accepted here' }, { status: 403 })
    if (Number(request.headers.get('content-length') ?? 0) > RPC_MAX_BODY) return json({ error: 'request too large' }, { status: 413 })
    const text = await request.text()
    if (text.length > RPC_MAX_BODY) return json({ error: 'request too large' }, { status: 413 })
    let body = null
    try { body = JSON.parse(text) } catch { /* answered below */ }
    const calls = Array.isArray(body) ? body : [body]
    if (calls.length > RPC_MAX_BATCH) return json({ error: `at most ${RPC_MAX_BATCH} calls per request` }, { status: 413 })
    if (!body || !calls.length || calls.some((c) => !RPC_ALLOWED.has(c?.method))) {
      return json({ error: 'method not allowed' }, { status: 403 })
    }
    const upstream = await fetch(env.HELIUS_RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: text,
    })
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { 'content-type': 'application/json' },
    })
  }

  return json({ error: 'not found' }, { status: 404 })
}

// '/launch/index.html' would be redirected to '/launch/' by the assets handler's
// trailing-slash rule, so ask for the directory form directly.
const shell = (section, url, request, env) =>
  env.ASSETS.fetch(new Request(new URL(`${section}/`, url.origin), request))

/** On-chain text, kept to one tidy line before it goes anywhere near a card. */
const oneLine = (v, cap = 140) => {
  const clean = String(v ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > cap ? clean.slice(0, cap - 1) + '…' : clean
}

/** What stands behind a backing coin, in a phrase that follows its symbol. */
function backedBy(quoteMint) {
  const extra = EXTRA_QUOTES.find((q) => q.mint === quoteMint)
  if (!extra) return 'an ownership coin launched on MetaDAO with a treasury behind it'
  return extra.backing
    ? `a coin backed by ${extra.backing.label.replace(/^A /, 'a ')} on ${extra.backing.project}`
    : extra.theme === 'stocks' ? `${extra.name}, a tokenized share`
    : extra.theme === 'preipo' ? `${extra.name}, a tokenized share of a company before it lists`
    : `${extra.name}, one of the Solana Majors`
}

/**
 * Absolute http(s) only, or nothing. A creator's links are fetched by strangers'
 * servers and shown in strangers' wallets, so anything else is dropped at the door.
 */
function httpUrl(value) {
  try {
    const url = new URL(String(value ?? ''))
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : ''
  } catch {
    return ''
  }
}

/** The same, as null: a card would rather have no image than an empty one. */
const cardImage = (value) => httpUrl(value) || null

/**
 * Where the news goes. Each is silent unless its own credentials are set, so adding
 * one never disturbs the other — and neither disturbs a site running without both.
 *
 * `events` is which of the two moments a channel actually posts. A channel that does
 * not post an event still writes it down, so turning it back on starts from the next
 * coin rather than replaying every one it stayed quiet through — the same reason a
 * channel's first run remembers without announcing.
 */
const CHANNELS = [
  {
    id: 'telegram',
    // Telegram is a room people opted into, and it costs nothing.
    events: ['launched', 'graduated', 'pump'],
    ready: (env) => Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
    pump: (env, coin, change, origin) => telegram.announce(env, {
      text: telegram.pumpMessage(coin, change, launchUrl(coin, origin)), preview: launchUrl(coin, origin),
    }),
    launched: (env, coin, origin, image) => telegram.announce(env, {
      text: telegram.launchedMessage(coin, origin), photo: image, preview: telegram.coinUrl(coin, origin),
    }),
    graduated: (env, coin, origin, image) => telegram.announce(env, {
      text: telegram.graduatedMessage(coin, origin), photo: image, preview: telegram.coinUrl(coin, origin),
    }),
  },
  {
    id: 'x',
    // Graduations only. A launch is cheap to make and there are many of them, so
    // announcing every one buries the timeline in coins that may never fill their
    // curve — and each post carrying a link costs $0.20. A graduation is rare, it is
    // the moment that means something, and it stays affordable.
    //
    // A big move in an ownership coin used to be posted here too. It read as a price
    // call on a coin that is not ours, several times a week, and it is off. The same
    // post still goes to the Telegram group, where it costs nothing and is asked for.
    events: ['graduated'],
    pump: (env, coin, change, origin) => x.announce(env, { text: x.pumpMessage(coin, change, launchUrl(coin, origin)) }),
    ready: (env) => Boolean(env.X_CONSUMER_KEY && env.X_CONSUMER_SECRET && env.X_ACCESS_TOKEN && env.X_ACCESS_SECRET),
    launched: async (env, coin, origin, image) =>
      x.announce(env, { text: x.launchedMessage(coin, origin), image: await imageBytes(env, image) }),
    graduated: async (env, coin, origin, image) =>
      x.announce(env, { text: x.graduatedMessage(coin, origin), image: await imageBytes(env, image) }),
  },
]

/**
 * What each channel has already said, migrating the single-channel record.
 *
 * The old list becomes Telegram's, because that is whose it was. X gets nothing,
 * which its first run reads as "learn the state and say nothing" — the alternative
 * is thirty-six coins arriving on the timeline at once.
 */
async function announcedSoFar(env) {
  const v2 = await env.REGISTRY.get(ANNOUNCED_KEY, 'json')
  if (v2) return v2
  const v1 = await env.REGISTRY.get(ANNOUNCED_KEY_V1, 'json')
  return v1 ? { telegram: { launched: v1.launched ?? [], graduated: v1.graduated ?? [] } } : {}
}

/** The coin's artwork as a url, for a channel that fetches it itself. */
async function coinArtwork(env, coin) {
  try { return cardImage((await launchMetadata(env, coin.uri))?.image) } catch { return null }
}

/**
 * The same artwork as bytes, for a channel that needs us to upload it.
 *
 * Read straight out of R2 when the url is one of ours: a Worker fetching a url it
 * serves itself never gets an answer — the subrequest loops back and times out at
 * 522. Anything hosted elsewhere is fetched normally, with a ceiling, because
 * whoever launched the coin chose where "elsewhere" is.
 */
async function imageBytes(env, url) {
  if (!url) return null
  try {
    const key = String(url).match(/\/i\/([^/?#]+)$/)?.[1]
    if (key && env.IMAGES) {
      const object = await env.IMAGES.get(key)
      if (!object) return null
      return { bytes: await object.arrayBuffer(), type: object.httpMetadata?.contentType ?? 'image/png' }
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    const bytes = await res.arrayBuffer()
    return bytes.byteLength > 5_000_000 ? null : { bytes, type: res.headers.get('content-type') ?? 'image/png' }
  } catch (e) {
    console.error(`artwork bytes unavailable: ${e.message}`)
    return null
  }
}

/**
 * Posts new coins, once each, to every channel that is configured.
 *
 * The record is written even when nothing is announced, and a channel's very first
 * run only writes it — otherwise switching one on would fire every coin ever
 * launched into it at once.
 */
async function announceLaunches(env, launches) {
  if (!env.REGISTRY) return
  const live = CHANNELS.filter((c) => c.ready(env))
  if (!live.length) return

  const origin = env.PUBLIC_ORIGIN || 'https://letsfuckingown.fun'
  const seen = await announcedSoFar(env)
  const next = { ...seen }
  // Fetched once and shared: two channels want the same picture, and the metadata
  // lives behind a request to whatever uri the creator published.
  const artwork = new Map()
  let changed = false

  for (const channel of live) {
    const record = seen[channel.id]
    const known = new Set(record?.launched ?? [])
    const fresh = launches.filter((l) => !known.has(l.baseMint))
    if (!fresh.length) continue

    const posted = []
    if (record && channel.events.includes('launched')) {
      for (const coin of fresh) {
        if (!artwork.has(coin.baseMint)) artwork.set(coin.baseMint, await coinArtwork(env, coin))
        // Written down only once the channel has actually heard it. A wrong token or
        // a brief outage then retries on the next pass, rather than marking the news
        // as delivered and losing it.
        if ((await channel.launched(env, coin, origin, artwork.get(coin.baseMint)))?.ok) {
          posted.push(coin.baseMint)
        }
      }
    } else {
      posted.push(...fresh.map((l) => l.baseMint))
      console.log(record
        ? `${channel.id}: remembering ${fresh.length} launch(es) it does not announce`
        : `${channel.id}: first run, remembering ${launches.length} coin(s) without announcing`)
    }
    if (!posted.length) continue

    next[channel.id] = {
      launched: [...known, ...posted].slice(-500),
      graduated: record?.graduated ?? [],
    }
    changed = true
  }

  if (changed) await env.REGISTRY.put(ANNOUNCED_KEY, JSON.stringify(next))
}

/**
 * Posts the biggest mover in the catalogue, if one qualifies, to every channel that
 * has not already posted it today.
 *
 * One coin per run, and the run is every ten minutes: two coins pumping at once come
 * out ten minutes apart rather than as a burst. Remembered per channel, so X refusing a
 * post does not stop Telegram from having said it, nor Telegram's success stop X from
 * trying again next run. A coin is only posted if it has a tier open — a link to launch
 * against a coin nobody can launch against is worse than no post.
 */
async function announcePumps(env, catalogue) {
  if (!env.REGISTRY) return
  const channels = CHANNELS.filter((c) => c.ready(env) && c.events.includes('pump'))
  if (!channels.length) return

  const origin = env.PUBLIC_ORIGIN || 'https://letsfuckingown.fun'
  const day = new Date().toISOString().slice(0, 10)
  const counts = Object.fromEntries(await Promise.all(channels.map(async (c) =>
    [c.id, Number(await env.REGISTRY.get(`pumps:v1:${c.id}:day:${day}`)) || 0])))
  const open = channels.filter((c) => counts[c.id] < PUMP.dailyCap)
  if (!open.length) return

  for (const { coin, change } of pumpCandidates(catalogue?.coins)) {
    const due = []
    for (const c of open) {
      if (!(await env.REGISTRY.get(`pumps:v1:${c.id}:${coin.mint}`))) due.push(c)
    }
    if (!due.length) continue
    const tiers = await Promise.all(TIERS.map((t) => env.REGISTRY.get(`config:${coin.mint}:${t.id}`)))
    if (!tiers.some(Boolean)) continue

    for (const c of due) {
      const result = await c.pump(env, coin, change, origin).catch((e) => ({ ok: false, error: e.message }))
      if (!result?.ok) continue
      await env.REGISTRY.put(`pumps:v1:${c.id}:${coin.mint}`, JSON.stringify({ change, at: new Date().toISOString() }), { expirationTtl: PUMP.cooldownSeconds })
      await env.REGISTRY.put(`pumps:v1:${c.id}:day:${day}`, String(counts[c.id] + 1), { expirationTtl: 2 * 24 * 60 * 60 })
      console.log(`pump posted on ${c.id}: ${coin.symbol} +${Math.round(change)}%`)
    }
    return
  }
}

/** Posts one graduation to every channel that has not already said it. */
async function announceGraduation(env, coin) {
  if (!env.REGISTRY) return
  const live = CHANNELS.filter((c) => c.ready(env))
  if (!live.length) return

  const origin = env.PUBLIC_ORIGIN || 'https://letsfuckingown.fun'
  const seen = await announcedSoFar(env)
  const next = { ...seen }
  let image
  let changed = false

  for (const channel of live) {
    const record = seen[channel.id]
    const graduated = new Set(record?.graduated ?? [])
    if (graduated.has(coin.baseMint)) continue
    if (channel.events.includes('graduated')) {
      if (image === undefined) image = await coinArtwork(env, coin)
      // Retried on the next pass rather than silently dropped.
      if (!(await channel.graduated(env, coin, origin, image))?.ok) continue
    }
    graduated.add(coin.baseMint)
    next[channel.id] = { launched: record?.launched ?? [], graduated: [...graduated].slice(-500) }
    changed = true
  }

  if (changed) await env.REGISTRY.put(ANNOUNCED_KEY, JSON.stringify(next))
}

// A metadata document is a few hundred bytes of JSON. A uri that answers with
// something else, or slowly, is not worth waiting on.
const METADATA_MAX_BYTES = 64 * 1024
const METADATA_TIMEOUT = 5_000

/**
 * The JSON a launch published for its token.
 *
 * Read straight from the bucket when it is ours. Fetching the uri instead sends the
 * request out of the worker, across Cloudflare's edge and back in as an anonymous
 * visitor — which the zone's bot protection answers with a 403. That is exactly why
 * every shared coin link fell back to the site banner: the fetch threw, the image
 * stayed null, and the rewrite quietly left the defaults alone.
 */
async function launchMetadata(env, uri) {
  const key = String(uri ?? '').match(/\/i\/([^/?#]+)$/)?.[1]
  if (key && env.IMAGES) {
    const object = await env.IMAGES.get(key)
    return object ? JSON.parse(await object.text()) : null
  }
  // A token whose metadata lives somewhere else is still worth reading — within
  // limits, because whoever launched it chose where "somewhere else" is.
  if (!httpUrl(uri)) return null
  const res = await fetch(uri, { signal: AbortSignal.timeout(METADATA_TIMEOUT), cf: { cacheTtl: 3600, cacheEverything: true } })
  if (!res.ok || Number(res.headers.get('content-length') ?? 0) > METADATA_MAX_BYTES) return null
  const text = await res.text()
  return text.length > METADATA_MAX_BYTES ? null : JSON.parse(text)
}

/**
 * What a link to one coin should say when it is pasted somewhere.
 *
 * Read from the cached launches list, which is what makes this cheap enough to do
 * on every crawl; the picture comes from the metadata JSON the launch published, so
 * it is the coin's own artwork rather than the site's banner. A coin the list has
 * not caught up with yet simply keeps the site card.
 */
async function coinCard(env, mint, origin) {
  const cached = env.REGISTRY ? await env.REGISTRY.get(LAUNCHES_KEY, 'json') : null
  const coin = (cached?.launches ?? []).find((l) => l.baseMint === mint)
  if (!coin) return null

  // The picture is drawn for the coin: its artwork, ticker and market cap (src/og.mjs).
  // Ten-minute buckets in the address, so a platform that keeps an image per url still
  // picks up a fresh market cap on a later share.
  const image = `${origin}/og/coins/${mint}.png?t=${Math.floor(Date.now() / 600_000)}`

  const symbol = oneLine(coin.symbol || '?', 24)
  const name = oneLine(coin.name || symbol, 60)
  const quote = oneLine(coin.quoteSymbol || '?', 24)
  const raised = Number(coin.quoteReserve ?? 0) / tokenUnit(coin.quoteMint)
  const pct = coin.threshold ? Math.min(100, (raised / coin.threshold) * 100) : 0
  const progress = coin.isMigrated
    ? 'Graduated to its Meteora pool.'
    : `${raised.toLocaleString('en-US', { maximumFractionDigits: 0 })} of ${Number(coin.threshold).toLocaleString('en-US')} ${quote} raised — ${pct.toFixed(1)}% of the way to graduation.`

  return {
    title: `${symbol} — paired with ${quote} · LFOWN`,
    description: `${name} is a memecoin on LFOWN, paired with ${quote}, ${backedBy(coin.quoteMint)}. ${progress}`,
    url: `${origin}/coins/${mint}`,
    image,
    sized: true, // 1200×630, as drawn
  }
}

/**
 * What a coin's share card shows: its launches entry, artwork and market cap, at the last
 * trade's price from the cached chart and the supply read from chain.
 */
async function shareCardInput(env, mint) {
  const cached = env.REGISTRY ? await env.REGISTRY.get(LAUNCHES_KEY, 'json') : null
  const coin = (cached?.launches ?? []).find((l) => l.baseMint === mint)
  if (!coin) return null
  const supplyOf = async () => {
    const res = await fetch(env.HELIUS_RPC, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenSupply', params: [mint] }),
    })
    return Number((await res.json())?.result?.value?.uiAmount ?? 0)
  }
  const [artwork, chart, supply, logo] = await Promise.all([
    coinArtwork(env, coin).then((u) => imageBytes(env, u)),
    chartFor(env, mint).catch(() => ({ points: [] })),
    supplyOf().catch(() => 0),
    env.ASSETS.fetch(new Request('https://assets.local/assets/logo-mark.png')).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null),
  ])
  const last = chart.points?.length ? chart.points[chart.points.length - 1].price : 0
  const usd = Number(coin.quoteUsdPrice ?? 0)
  return { coin, artwork, logo, marketCap: last && usd && supply ? last * usd * supply : null }
}

// Which card field each tag carries. Anything not listed is left alone.
const CARD_TAGS = {
  description: (c) => c.description,
  'og:url': (c) => c.url,
  'og:title': (c) => c.title,
  'og:description': (c) => c.description,
  'og:image': (c) => c.image,
  'twitter:title': (c) => c.title,
  'twitter:description': (c) => c.description,
  'twitter:image': (c) => c.image,
}

/**
 * One creator's card: what they have launched, and what it has taken.
 *
 * The picture is their best-earning coin's artwork. A wallet has no image of its
 * own, and a generic banner tells a reader nothing about whose page they are being
 * shown — whereas the coin they are best known for does.
 */
async function creatorCard(env, wallet, origin) {
  const cached = env.REGISTRY ? await env.REGISTRY.get(LAUNCHES_KEY, 'json') : null
  // Keyed as the creator page is: by who is paid the creator's part.
  const mine = (cached?.launches ?? []).filter((l) => (l.feeWallet ?? l.creator) === wallet)
  if (!mine.length) return null

  const report = env.REGISTRY ? (await env.REGISTRY.get(FEES_KEY, 'json'))?.report : null
  const earned = new Map((report?.coins ?? []).map((c) => [c.baseMint, c]))
  const best = [...mine].sort(
    (a, b) => (earned.get(b.baseMint)?.totalUsd ?? 0) - (earned.get(a.baseMint)?.totalUsd ?? 0))[0]

  const generated = mine.reduce((t, c) => t + (earned.get(c.baseMint)?.totalUsd ?? 0), 0)
  const graduated = mine.filter((c) => c.isMigrated).length

  let image = null
  if (best?.uri) {
    try { image = cardImage((await launchMetadata(env, best.uri))?.image) }
    catch (e) { console.error(`creator card ${wallet}: metadata unreadable: ${e.message}`) }
  }

  const money = generated >= 1
    ? `$${Math.round(generated).toLocaleString('en-US')}`
    : `$${generated.toFixed(2)}`
  const coins = `${mine.length} coin${mine.length > 1 ? 's' : ''}`
  const grad = graduated ? `, ${graduated} graduated` : ''

  return {
    title: `${wallet.slice(0, 4)}…${wallet.slice(-4)} — ${coins} on LFOWN`,
    description: `This wallet has launched ${coins} on LFOWN${grad}. Together they have taken ${money} in trading fees, split between the creator and the LFOWN DAO.`,
    url: `${origin}/creator/${wallet}`,
    image,
  }
}

/** The creator shell, with its card rewritten for this one wallet. */
async function creatorShell(wallet, url, request, env) {
  const page = await shell('/creator', url, request, env)
  const card = await creatorCard(env, wallet, env.PUBLIC_ORIGIN || url.origin).catch((e) => {
    console.error(`card for ${wallet} failed: ${e.message}`)
    return null
  })
  return card ? rewriteCard(page, card) : page
}

/**
 * The coins shell, with its card rewritten for this one coin.
 *
 * Crawlers do not run JavaScript, so this has to happen on the way out. HTMLRewriter
 * streams, so the page is not buffered to do it.
 */
async function coinShell(mint, url, request, env) {
  // The coin list is the home page now, and a coin's page is drawn by the same app.
  const page = await env.ASSETS.fetch(new Request(new URL('/', url.origin), request))
  const card = await coinCard(env, mint, env.PUBLIC_ORIGIN || url.origin).catch((e) => {
    console.error(`card for ${mint} failed: ${e.message}`)
    return null
  })
  if (!card) return page
  return rewriteCard(page, card)
}

/**
 * Stamps one card onto a shell on the way out. Crawlers do not run JavaScript, so
 * this has to happen here rather than in the page's own script.
 */
function rewriteCard(page, card) {
  return new HTMLRewriter()
    .on('title', { element: (el) => el.setInnerContent(card.title) })
    .on('meta', {
      element(el) {
        const key = el.getAttribute('property') ?? el.getAttribute('name')
        // The banner's dimensions are the banner's. A token's artwork is whatever
        // its creator uploaded, and stating a size we have not measured is worse
        // than stating none.
        if (key === 'og:image:width' || key === 'og:image:height') {
          if (card.image && !card.sized) el.remove()
          return
        }
        const value = CARD_TAGS[key]?.(card)
        if (value) el.setAttribute('content', value)
      },
    })
    .transform(page)
}

/**
 * Every DBC config LFOwn has opened. This is what makes a pool ours: the migration
 * is permissionless and costs the payer real SOL, so anything that spends the
 * keeper's key has to be able to prove the pool came from one of these.
 *
 * Read in one go rather than one key after another: with a few dozen coins and three
 * tiers this is a hundred-odd reads, and in sequence they were most of what a
 * graduation request cost.
 */
async function ourConfigs(env) {
  if (!env.REGISTRY) return []
  // The catalogue only names and prices the coins; which pools are ours comes from KV.
  // Without it, Jupiter does the naming below, and the memes stay listed.
  const { coins } = await readCatalogue(env).catch((e) => {
    console.error(`launches: catalogue unavailable (${e.message}); naming every pair from Jupiter`)
    return { coins: [] }
  })
  // Every config LFOwn ever opened, read from KV itself rather than from the catalogue:
  // a coin that leaves the catalogue (MetaDAO misreporting its treasury, say) must not
  // take the memes launched against it off the site. Retired configs are read too: a
  // coin launched on one still trades, and a fee change should not make it disappear.
  const names = await configKeyNames(env)
  const byMint = new Map(coins.map((c) => [c.mint, c]))
  // A coin outside the catalogue is named and priced from Jupiter instead.
  const missing = [...new Set(names.map((n) => n.split(':')[1]))].filter((m) => !byMint.has(m))
  if (missing.length) {
    const found = await fetch(`${JUP.tokens}?query=${missing.join(',')}`, { headers: { accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : [])).catch(() => [])
    for (const t of found) byMint.set(t.id, { mint: t.id, symbol: t.symbol, usdPrice: Number(t.usdPrice) || 0 })
  }
  const tiers = new Set(TIERS.map((t) => t.id))
  const values = await Promise.all(names.map((name) => env.REGISTRY.get(name)))
  const configs = []
  names.forEach((name, i) => {
    const [, mint, tier] = name.split(':')
    const coin = byMint.get(mint)
    if (!values[i] || !tiers.has(tier) || !coin) return
    const { config, threshold, transferFeeBps = 0 } = JSON.parse(values[i])
    configs.push({ config, threshold, mint, symbol: coin.symbol, usdPrice: coin.usdPrice, tier, transferFeeBps })
  })
  return configs
}

/** Pools across every config LFOwn has opened, with their tokens' metadata. */
async function collectLaunches(env) {
  const [{ Connection, PublicKey }, { DynamicBondingCurveClient }] = await Promise.all([
    import('@solana/web3.js'),
    import('@meteora-ag/dynamic-bonding-curve-sdk'),
  ])
  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const client = new DynamicBondingCurveClient(connection, 'confirmed')

  const launches = await listLaunches(client, connection, PublicKey, await ourConfigs(env))
  const now = new Date().toISOString()
  return { updatedAt: now, discoveredAt: now, count: launches.length, launches }
}

/**
 * The Worker's one signing key, used to claim fees and to crank graduations.
 *
 * It is a hot key, and it is worth more than it looks: it is the fee claimer written
 * into every config, which cannot be changed, and after a graduation it holds
 * LFOwn's position in the coin's pool, which is a transferable NFT. Whoever takes it
 * takes the partner's share of every curve opened so far and the graduated income of
 * every coin already graduated, for good. The treasury itself is out of reach — it is
 * a receiver, and receiving needs no signature — but "at most the fees since the
 * last sweep" would be the wrong thing to believe. See the README before moving it.
 */
async function loadCollector(env) {
  return loadKey(env.FEE_COLLECTOR_KEY)
}

/**
 * The key that claims what creators gave their holders, and hands it on.
 *
 * Kept apart from the collector on purpose. What it touches is owed to other people
 * rather than to LFOwn, and it is emptied every run — a coin is left in its vault
 * until it is worth paying out, so between runs this key holds nothing at all. It
 * pays for nothing either; the collector covers fees and account rent, so this one
 * needs no SOL.
 */
async function loadHolderPot(env) {
  return loadKey(env.HOLDER_POT_KEY)
}

async function loadKey(secret) {
  if (!secret) return null
  const { Keypair } = await import('@solana/web3.js')
  const trimmed = secret.trim()
  const bytes = trimmed.startsWith('[') ? Uint8Array.from(JSON.parse(trimmed)) : decodeBase58(trimmed)
  return Keypair.fromSecretKey(bytes)
}

/**
 * A minute-by-minute look for a curve that has filled.
 *
 * The instant trigger only fires on trades made through these screens — and Jupiter
 * routes into these pools, so a buy on jup.ag, or in any wallet that swaps through
 * it, fills a curve without ever telling us. Ten minutes is a long time to leave a
 * launch frozen at 100% with its liquidity stuck on the curve.
 *
 * Cheap enough to run every minute: the thresholds come from KV, where they were
 * written when the config was opened and never change, and every live pool is read
 * in a single batched call whatever their number. Deciding is all this does — the
 * spending is left to crankOne, which validates everything again from chain.
 */
async function watchGraduations(env) {
  // Rebuilt rather than skipped when the list is missing. It goes missing in
  // ordinary circumstances — the catalogue job failed, the entry expired — and
  // reading without rebuilding left this watch blind exactly when a curve was most
  // likely to be sitting full.
  const cached = await readLaunches(env)

  // The same pass that watches for a full curve is the one that notices a new coin.
  await announceLaunches(env, cached.launches ?? []).catch((e) => console.error(`telegram launches: ${e.message}`))

  const live = (cached.launches ?? []).filter((l) => !l.isMigrated && l.threshold)
  if (!live.length) return { checked: 0 }

  const [{ Connection, PublicKey }, { DynamicBondingCurveClient }] =
    await Promise.all([import('@solana/web3.js'), import('@meteora-ag/dynamic-bonding-curve-sdk')])
  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const client = new DynamicBondingCurveClient(connection, 'confirmed')
  const program = client.state.program ?? client.program

  const infos = await connection.getMultipleAccountsInfo(live.map((l) => new PublicKey(l.pool)))
  for (let i = 0; i < live.length; i++) {
    if (!infos[i]) continue
    let state
    try {
      state = program.coder.accounts.decode('virtualPool', infos[i].data).poolState
    } catch (e) {
      console.error(`graduation watch: ${live[i].symbol ?? live[i].pool} could not be decoded: ${e.message}`)
      continue
    }
    if (state.isMigrated) continue
    if (Number(state.quoteReserve.toString()) / tokenUnit(live[i].quoteMint) < live[i].threshold) continue
    console.log(`graduation watch: ${live[i].symbol ?? live[i].baseMint} has filled`)
    return crankOne(env, live[i].baseMint)
  }
  return { checked: live.length }
}

/**
 * Keeps the reserve of `own` addresses that agent launches draw from topped up.
 *
 * Capped well inside a scheduled run's CPU allowance: about five seconds of search
 * per address in workerd, so a run adds two or three and an empty reserve is full
 * again within ten minutes. A full reserve costs one list call and nothing else.
 */
async function refillMintPool(env) {
  if (!env.REGISTRY) return
  const { refill } = await import('./lib/mint-pool.mjs')
  const { had, added } = await refill(env.REGISTRY, { budgetMs: 12_000 })
  if (added) console.log(`mint pool: ${had} → ${had + added}`)
}

const EMPTY_REPORT = () => ({
  updatedAt: new Date().toISOString(),
  coins: [],
  totals: { generatedUsd: 0, lfownUsd: 0, creatorUsd: 0, holdersUsd: 0, meteoraUsd: 0 },
  pending: true,
})

/** The fee report from KV, rebuilt behind the response once it is FEES_FRESH old. */
async function readFeeReport(env, ctx) {
  const cached = env.REGISTRY ? await env.REGISTRY.get(FEES_KEY, 'json') : null
  if (cached?.report) {
    if (ctx && Date.now() - (cached.at ?? 0) > FEES_FRESH) {
      ctx.waitUntil(buildFeeReport(env).catch((e) => console.error('fee report rebuild failed:', e.message)))
    }
    return cached.report
  }
  // Nothing stored at all — the only case anyone still waits for the whole build,
  // and only one of them builds it. The rest wait for that copy to land.
  const built = await buildFeeReport(env)
  if (built) return built
  return (await waitForKey(env, FEES_KEY, 25_000))?.report ?? EMPTY_REPORT()
}

// ── rewards and $LFOWN ───────────────────────────────────────────────────────
const REWARDS_FRESH = 5 * 60_000
const LFOWN_FRESH = 10 * 60_000
const LFOWN_MINT = '5gDnzAC4EEFmTjFzFjHUXS7wx5Cdvi2NTKGZT61meta'

/**
 * A page's data, stored with the time it was built. Served from store whatever its
 * age and rebuilt behind the response once stale; only a first-ever request waits.
 */
async function readCached(env, ctx, name, fresh, build) {
  const key = `page:${name}:v1`
  const cached = env.REGISTRY ? await env.REGISTRY.get(key, 'json') : null
  const rebuild = () => withLock(env, `page:${name}`, async () => {
    const data = await build(env)
    if (env.REGISTRY) await env.REGISTRY.put(key, JSON.stringify({ data, at: Date.now() }), { expirationTtl: 7 * 86_400 })
    return data
  })
  if (cached?.data) {
    if (Date.now() - (cached.at ?? 0) > fresh) ctx?.waitUntil(rebuild().catch((e) => console.error(`${name} rebuild failed: ${e.message}`)))
    return cached.data
  }
  return (await rebuild()) ?? (await waitForKey(env, key, 25_000))?.data ?? {}
}

async function buildRewards(env) {
  const [{ Connection, PublicKey }, rewards] = await Promise.all([import('@solana/web3.js'), import('./lib/rewards.mjs')])
  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const stateKey = 'rewards:state:v1'
  const stored = env.REGISTRY ? await env.REGISTRY.get(stateKey, 'json') : null
  const state = await rewards.updatePayouts(connection, PublicKey, env.HELIUS_RPC, FEES.holderPot, stored)
  if (env.REGISTRY) await env.REGISTRY.put(stateKey, rewards.serialise(state))
  const [{ coins }, report, list] = await Promise.all([readCatalogue(env), readFeeReport(env), readLaunches(env)])
  // Payouts are in backing coins; a coin that is not (or no longer) in the catalogue
  // is priced from the launches that pair with it.
  const prices = new Map(coins.map((c) => [c.mint, c.usdPrice]))
  const symbols = new Map(coins.map((c) => [c.mint, c.symbol]))
  for (const l of list.launches ?? []) {
    if (!prices.has(l.quoteMint) && l.quoteUsdPrice) prices.set(l.quoteMint, l.quoteUsdPrice)
    if (!symbols.has(l.quoteMint) && l.quoteSymbol) symbols.set(l.quoteMint, l.quoteSymbol)
  }
  return rewards.rewardsView(state, { prices, symbols, report })
}

async function buildLfown(env) {
  const { Connection, PublicKey } = await import('@solana/web3.js')
  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const [{ coins }, report] = await Promise.all([readCatalogue(env), readFeeReport(env)])
  const token = coins.find((c) => c.mint === LFOWN_MINT) ?? null
  const prices = new Map(coins.map((c) => [c.mint, c.usdPrice]))
  const symbols = new Map(coins.map((c) => [c.mint, c.symbol]))
  prices.set(USDC_MINT, 1)
  symbols.set(USDC_MINT, 'USDC')

  // What the DAO treasury holds: every token account it owns, under either token program
  // (fees in PUMP, a stock or a PreStock are Token-2022), priced where we can.
  const owner = new PublicKey(FEES.treasury)
  const byProgram = (program) => connection.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(program) })
  const [accounts, lamports, supply] = await Promise.all([
    Promise.all([byProgram(TOKEN_PROGRAM), byProgram(TOKEN_2022_PROGRAM)]).then(([a, b]) => ({ value: [...a.value, ...b.value] })),
    connection.getBalance(owner),
    connection.getTokenSupply(new PublicKey(LFOWN_MINT)).then((r) => Number(r.value.uiAmount) || 0).catch(() => 0),
  ])
  const holdings = accounts.value
    .map((a) => a.account.data.parsed.info)
    .map((i) => ({ mint: i.mint, amount: Number(i.tokenAmount.uiAmount) || 0 }))
    .filter((h) => h.amount > 0)
  const unpriced = holdings.filter((h) => !prices.has(h.mint)).map((h) => h.mint)
  if (unpriced.length) {
    try {
      const res = await fetch(`https://lite-api.jup.ag/price/v3?ids=${unpriced.slice(0, 50).join(',')}`)
      const found = await res.json()
      for (const [mint, p] of Object.entries(found ?? {})) if (p?.usdPrice) prices.set(mint, Number(p.usdPrice))
    } catch { /* unpriced holdings are listed without a value */ }
  }
  const treasury = holdings
    .map((h) => ({ ...h, symbol: symbols.get(h.mint) ?? `${h.mint.slice(0, 4)}…${h.mint.slice(-4)}`, usd: h.amount * (prices.get(h.mint) ?? 0) }))
    .sort((a, b) => b.usd - a.usd)
  return {
    updatedAt: new Date().toISOString(),
    // Market cap from the same price the page prints and the supply on chain, rather
    // than Jupiter's figure, which trails the price and disagreed with it on the page.
    token: token ? { ...token, supply, mcap: supply * token.usdPrice } : null,
    treasuryAddress: FEES.treasury,
    treasury,
    sol: lamports / 1e9,
    treasuryUsd: treasury.reduce((s, h) => s + h.usd, 0),
    feesToDaoUsd: report?.totals?.lfownUsd ?? 0,
    feesGeneratedUsd: report?.totals?.generatedUsd ?? 0,
  }
}

/** Builds the fee report and stores it with the time it was built — one at a time. */
function buildFeeReport(env) {
  return withLock(env, 'fees', async () => {
    const [{ Connection }, { DynamicBondingCurveClient }] = await Promise.all([
      import('@solana/web3.js'),
      import('@meteora-ag/dynamic-bonding-curve-sdk'),
    ])
    const connection = new Connection(env.HELIUS_RPC, 'confirmed')
    const client = new DynamicBondingCurveClient(connection, 'confirmed')
    const [list, { coins }] = await Promise.all([readLaunches(env), readCatalogue(env)])

    const report = await feeReport(client, connection, list.launches, {
      prices: new Map(coins.map((c) => [c.mint, c.usdPrice])),
    })
    // A report built from a list that was still being rebuilt is not worth keeping.
    if (env.REGISTRY && !list.pending) {
      await env.REGISTRY.put(FEES_KEY, JSON.stringify({ report, at: Date.now() }), { expirationTtl: 86_400 })
    }
    return report
  })
}

/** Remembers that a mint has no chart to build, so the next request does not look again. */
async function denyChart(env, mint, error) {
  if (env.REGISTRY) {
    await env.REGISTRY.put(CHART_KEY(mint), JSON.stringify({ denied: true, error, at: Date.now() }), { expirationTtl: 3600 })
  }
  return { points: [], error, denied: true }
}

async function chartFor(env, mint, { fresh = false } = {}) {
  const cached = env.REGISTRY ? JSON.parse((await env.REGISTRY.get(CHART_KEY(mint))) ?? 'null') : null
  if (cached?.denied) return { points: [], error: cached.error, denied: true }
  // `fresh`: the growth feed needs every trade up to now, cooldown or not.
  if (!fresh && cached && Date.now() - (cached.at ?? 0) < CHART_COOLDOWN) return { points: cached.points, cached: true }

  const [{ Connection, PublicKey }, { DynamicBondingCurveClient }] =
    await Promise.all([import('@solana/web3.js'), import('@meteora-ag/dynamic-bonding-curve-sdk')])
  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const client = new DynamicBondingCurveClient(connection, 'confirmed')

  // Addresses are looked up once and kept. A coin the list knows is read by address,
  // which is one account; anything else is found by scanning the program, once, and
  // is then required to sit on one of our configs. This route used to index any
  // pool on the program for whoever asked, thirty parsed-transaction calls at a
  // time, and remember the result for ever.
  let legs = cached?.legs
  if (!legs) {
    const listed = (await env.REGISTRY?.get(LAUNCHES_KEY, 'json'))?.launches?.find((l) => l.baseMint === mint)
    let pool, state, quoteMint
    if (listed) {
      pool = listed.pool
      quoteMint = listed.quoteMint
      state = (await client.state.getPool(new PublicKey(listed.pool)))?.poolState
    } else {
      const wrapper = await client.state.getPoolByBaseMint(new PublicKey(mint)).catch(() => null)
      if (!wrapper) return denyChart(env, mint, 'no pool for this mint')
      const ours = new Set((await ourConfigs(env)).map((c) => c.config))
      if (!ours.has(wrapper.account.poolState.config.toBase58())) return denyChart(env, mint, 'not a pool LFOWN opened')
      pool = wrapper.publicKey.toBase58()
      state = wrapper.account.poolState
      quoteMint = (await client.state.getPoolConfig(state.config)).quoteMint.toBase58()
    }
    if (!state) return denyChart(env, mint, 'no pool for this mint')
    legs = [{
      kind: 'curve',
      pool,
      baseMint: state.baseMint.toBase58(),
      // Kept so the graduated pool can be derived later without another scan.
      quoteMint,
      baseVault: state.baseVault.toBase58(),
      quoteVault: state.quoteVault.toBase58(),
      baseDecimals: 6,
      quoteDecimals: tokenDecimals(quoteMint),
      newest: null,
    }]
  }

  // The second leg appears the day the coin graduates, and is kept from then on.
  if (!legs.some((l) => l.kind === 'amm')) {
    const amm = await ammLeg(connection, PublicKey, legs[0].baseMint, legs[0].quoteMint).catch((e) => {
      console.error(`chart for ${mint}: graduated pool unreadable: ${e.message}`)
      return null
    })
    if (amm) legs.push(amm)
  }

  const points = [...(cached?.points ?? [])]
  try {
    for (const leg of legs) {
      const fresh = await tradeHistory(connection, PublicKey, env.HELIUS_RPC, leg, { until: leg.newest })
      points.push(...fresh.points)
      if (fresh.newest) leg.newest = fresh.newest
    }
  } catch (e) {
    // A chart that cannot be extended is still worth drawing from what we have.
    console.error(`chart for ${mint} could not be built: ${e.message}`)
    return cached ? { points: cached.points, stale: true } : { points: [], error: e.message }
  }

  points.sort((a, b) => a.t - b.t)
  if (env.REGISTRY) {
    await env.REGISTRY.put(CHART_KEY(mint), JSON.stringify({ legs, points, at: Date.now() }), { expirationTtl: CHART_TTL })
  }
  return { points }
}

/**
 * Graduates one coin on request, if it really is ready.
 *
 * Nothing the caller says is taken on trust. The pool is read from chain; its
 * config has to be one LFOwn opened, or anyone could point this at a curve of their
 * own making — threshold set to nothing, filled for a few lamports — and have the
 * keeper pay ~0.03 SOL a time to migrate it; and the reserve has to have genuinely
 * reached the threshold.
 */
// ── the launch funnel ────────────────────────────────────────────────────────
/** Every step the pages report, in the order a launch goes through them. */
const FUNNEL_EVENTS = [
  'launch_open', 'mobile_no_wallet', 'open_in_wallet', 'step_token', 'random_used', 'step_review',
  'wallet_connected', 'sign_click', 'launched', 'launched_free', 'launch_error',
  'coin_open', 'coin_mobile_no_wallet', 'trade_click', 'traded',
]

/**
 * One more of `event` today on `device`. The count rides in the key's metadata so the
 * report can read a month of them from a single list call. Two increments in the same
 * instant can lose one — these are rates to read trends from, not a ledger.
 */
async function countEvent(env, event, device) {
  const key = `funnel:${new Date().toISOString().slice(0, 10)}:${device}:${event}`
  const { metadata } = await env.REGISTRY.getWithMetadata(key)
  await env.REGISTRY.put(key, '', { metadata: { n: (Number(metadata?.n) || 0) + 1 }, expirationTtl: 90 * 86400 })
}

async function readFunnel(env, days) {
  const since = new Date(Date.now() - (days - 1) * 86400_000).toISOString().slice(0, 10)
  const out = { days, since, events: FUNNEL_EVENTS, total: { mobile: {}, desktop: {} }, byDay: {} }
  if (!env.REGISTRY) return out
  let cursor
  do {
    const page = await env.REGISTRY.list({ prefix: 'funnel:', cursor })
    for (const { name, metadata } of page.keys) {
      const [, date, device, event] = name.split(':')
      if (date < since || !out.total[device]) continue
      const n = Number(metadata?.n) || 0
      out.total[device][event] = (out.total[device][event] ?? 0) + n
      ;((out.byDay[date] ??= { mobile: {}, desktop: {} })[device])[event] = n
    }
    cursor = page.list_complete ? null : page.cursor
  } while (cursor)
  return out
}

// ── sponsored launches ───────────────────────────────────────────────────────
const SPONSOR_COUNT = 'sponsor:count'
// One counter per wallet and UTC day, kept two days so a day's count outlives the day.
const sponsorDayKey = (wallet, now = new Date()) => `sponsor:day:${now.toISOString().slice(0, 10)}:${wallet}`
const DAY_KEY_TTL = 2 * 86_400
const sponsoredToday = async (env, wallet) => Number(await env.REGISTRY.get(sponsorDayKey(wallet))) || 0
// The same per network (see networkKey in src/lib/sponsor.mjs): one person, many wallets.
const sponsorNetKey = (net, now = new Date()) => `sponsor:net:${now.toISOString().slice(0, 10)}:${net}`
const sponsoredFromNet = async (env, net) => (net ? Number(await env.REGISTRY.get(sponsorNetKey(net))) || 0 : 0)
/** Below this the sponsor could not cover one more launch, so none is offered. */
const SPONSOR_FLOOR_LAMPORTS = 30_000_000 // one launch, pool and vault, with room to spare

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; Object.assign(this, extra) }
}

/** Whether LFOWN will pay for a launch right now, for this wallet on this network. */
async function sponsorStatus(env, wallet, ip = null) {
  const { SPONSORED_PER_WALLET_PER_DAY, SPONSORED_PER_IP_PER_DAY, networkKey } = await import('./lib/sponsor.mjs')
  const sponsor = await loadKey(env.SPONSOR_KEY).catch(() => null)
  const out = { enabled: false, perDay: SPONSORED_PER_WALLET_PER_DAY, sponsor: null, eligible: false, leftToday: 0 }
  if (!sponsor || !env.REGISTRY) return out

  const { Connection, PublicKey } = await import('@solana/web3.js')
  const balance = await new Connection(env.HELIUS_RPC, 'confirmed').getBalance(sponsor.publicKey).catch(() => 0)
  if (balance < SPONSOR_FLOOR_LAMPORTS) return out
  out.enabled = true
  out.sponsor = sponsor.publicKey.toBase58()

  let valid = false
  try { valid = Boolean(wallet) && PublicKey.isOnCurve(new PublicKey(wallet).toBytes()) } catch { valid = false }
  if (valid) {
    const net = await networkKey(ip)
    const [byWallet, byNet] = await Promise.all([sponsoredToday(env, wallet), sponsoredFromNet(env, net)])
    out.leftToday = Math.max(0, Math.min(SPONSORED_PER_WALLET_PER_DAY - byWallet, net ? SPONSORED_PER_IP_PER_DAY - byNet : Infinity))
    out.eligible = out.leftToday > 0
  }
  return out
}

/**
 * Checks, signs and sends a launch the sponsor pays for.
 *
 * A few per wallet and per network each UTC day; in all, as many as the sponsor's balance
 * pays for. KV cannot make the check and the claim one step, so two requests in the same
 * second could both pass; the sponsor's balance is what really bounds this.
 */
async function sponsorLaunch(env, encoded, ip = null) {
  const [{ Connection, Transaction, PublicKey }, sponsorLib, { waitFor }, { DynamicBondingCurveClient }, { DynamicFeeSharingClient }] = await Promise.all([
    import('@solana/web3.js'), import('./lib/sponsor.mjs'), import('./lib/confirm.mjs'),
    import('@meteora-ag/dynamic-bonding-curve-sdk'), import('@meteora-ag/dynamic-fee-sharing-sdk'),
  ])
  const status = await sponsorStatus(env, null)
  if (!status.enabled) throw new HttpError(409, 'Free launches are not available right now. Launch normally instead.')

  const sponsor = await loadKey(env.SPONSOR_KEY)
  if (!Array.isArray(encoded)) throw new HttpError(400, 'transactions are required')
  let txs
  try {
    txs = encoded.map((e) => Transaction.from(Uint8Array.from(atob(String(e)), (c) => c.charCodeAt(0))))
  } catch {
    throw new HttpError(400, 'transactions must be base64 Solana transactions')
  }

  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const dbcClient = new DynamicBondingCurveClient(connection, 'confirmed')
  const programs = {
    dbc: dbcClient.pool?.program ?? dbcClient.program ?? dbcClient.state.program,
    dfs: new DynamicFeeSharingClient(connection, 'confirmed').program,
  }
  let launch
  try {
    launch = sponsorLib.checkSponsored(txs, { sponsor: sponsor.publicKey, programs, configs: await ourConfigs(env) })
  } catch (e) {
    // Logged: a refusal is either an attack or a wallet doing something new, and the
    // second is only fixed by someone reading why.
    console.log(`sponsored launch refused: ${e.message}`)
    throw new HttpError(400, `This launch cannot be paid for by LFOWN: ${e.message}`)
  }

  const dayKey = sponsorDayKey(launch.creator)
  const net = await sponsorLib.networkKey(ip)
  const netKey = net && sponsorNetKey(net)
  const [today, fromNet] = await Promise.all([sponsoredToday(env, launch.creator), sponsoredFromNet(env, net)])
  if (today >= sponsorLib.SPONSORED_PER_WALLET_PER_DAY) {
    throw new HttpError(409, `This wallet has had its ${sponsorLib.SPONSORED_PER_WALLET_PER_DAY} free launches today. Launch normally, or come back tomorrow.`)
  }
  if (net && fromNet >= sponsorLib.SPONSORED_PER_IP_PER_DAY) {
    console.log(`sponsored launch refused: network over its ${sponsorLib.SPONSORED_PER_IP_PER_DAY} today (wallet ${launch.creator})`)
    throw new HttpError(409, `This connection has had its ${sponsorLib.SPONSORED_PER_IP_PER_DAY} free launches today. Launch normally, or come back tomorrow.`)
  }
  // Claimed before anything is sent, given back if nothing lands.
  await Promise.all([
    env.REGISTRY.put(dayKey, String(today + 1), { expirationTtl: DAY_KEY_TTL }),
    netKey && env.REGISTRY.put(netKey, String(fromNet + 1), { expirationTtl: DAY_KEY_TTL }),
  ])

  const signatures = []
  try {
    for (const [i, tx] of txs.entries()) {
      tx.partialSign(sponsor)
      // What this transaction would take from the sponsor, measured before it is sent.
      const before = await connection.getBalance(sponsor.publicKey, 'confirmed')
      const sim = await connection.simulateTransaction(tx, undefined, [sponsor.publicKey])
      if (sim.value.err) {
        const logs = (sim.value.logs ?? []).slice(-6).join(' | ')
        throw new HttpError(400, `transaction ${i} would fail: ${JSON.stringify(sim.value.err)}${logs ? ` — ${logs}` : ''}`)
      }
      const after = Number(sim.value.accounts?.[0]?.lamports ?? before)
      if (before - after > sponsorLib.MAX_SPONSOR_LAMPORTS) {
        throw new HttpError(400, `transaction ${i} would cost the sponsor ${(before - after) / 1e9} SOL, more than a launch can`)
      }
      const signature = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' })
      await waitFor(connection, signature, null, { timeoutMs: 60_000 })
      signatures.push(signature)
    }
  } catch (e) {
    if (!signatures.length) {
      await Promise.all([
        env.REGISTRY.put(dayKey, String(today), { expirationTtl: DAY_KEY_TTL }),
        netKey && env.REGISTRY.put(netKey, String(fromNet), { expirationTtl: DAY_KEY_TTL }),
      ]).catch(() => {})
    }
    if (e instanceof HttpError) { e.landed = signatures; throw e }
    throw new HttpError(/blockhash not found|expired/i.test(e.message) ? 410 : 502,
      /blockhash not found|expired/i.test(e.message) ? 'The launch took too long to reach us and expired. Sign it again.' : `The launch did not land: ${e.message}`,
      { landed: signatures })
  }

  // A running total, for the logs only.
  const used = (Number(await env.REGISTRY.get(SPONSOR_COUNT)) || 0) + 1
  await env.REGISTRY.put(SPONSOR_COUNT, String(used))
  console.log(`sponsored launch #${used} (${today + 1}/${sponsorLib.SPONSORED_PER_WALLET_PER_DAY} today for this wallet): ${launch.baseMint} for ${launch.creator}`)
  return { baseMint: launch.baseMint, signatures, leftToday: Math.max(0, sponsorLib.SPONSORED_PER_WALLET_PER_DAY - today - 1) }
}

async function crankOne(env, mint) {
  const [{ Connection, PublicKey }, { DynamicBondingCurveClient }] =
    await Promise.all([import('@solana/web3.js'), import('@meteora-ag/dynamic-bonding-curve-sdk')])
  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const client = new DynamicBondingCurveClient(connection, 'confirmed')

  // A coin the list knows is read by address, which is one account. Anything else
  // costs a scan of the program, which is why the route that calls this remembers
  // the answer for a mint that turns out to have no pool.
  const known = env.REGISTRY ? await env.REGISTRY.get(LAUNCHES_KEY, 'json') : null
  const listed = known?.launches?.find((l) => l.baseMint === mint)
  let poolAddress, pool
  if (listed) {
    poolAddress = new PublicKey(listed.pool)
    pool = (await client.state.getPool(poolAddress))?.poolState
  } else {
    const wrapper = await client.state.getPoolByBaseMint(new PublicKey(mint))
    if (wrapper) {
      poolAddress = wrapper.publicKey
      pool = wrapper.account.poolState
    }
  }
  if (!pool) return { ok: false, reason: 'no pool for that mint' }
  if (pool.isMigrated) return { ok: false, reason: 'already migrated' }

  const cfg = (await ourConfigs(env)).find((c) => c.config === pool.config.toBase58())
  if (!cfg) return { ok: false, reason: 'not a pool LFOWN opened' }

  // A coin the cached list has never heard of cannot be followed by the watch, and a
  // coin launched a minute ago is exactly that. It is added to the list here, now
  // that its pool has been read and found to be on one of our configs — so a curve
  // filled from Jupiter three minutes after launch is caught within a minute rather
  // than at the next catalogue rebuild. The launch page calls this endpoint once its
  // transaction has confirmed precisely so that this happens. The list used to be
  // dropped instead, and dropping it was something anyone could do to everyone.
  let record = listed
  if (known && !listed) {
    record = await launchEntry(connection, PublicKey, poolAddress, pool, cfg)
    await patchLaunches(env, mint, record)
  }

  const threshold = await client.state.getPoolMigrationQuoteThreshold(poolAddress)
  if (pool.quoteReserve.lt(threshold)) return { ok: false, reason: 'the curve is not full yet' }

  // Loaded last, once every claim in the request has been checked against chain.
  // Nothing that reaches this line can be refused any more, so this is the point
  // where the key becomes necessary — and until it, no test can spend anything.
  const collector = await loadCollector(env)
  if (!collector) return { ok: false, reason: 'the keeper key is not set' }

  // Best effort only: two buyers can fill the same curve a second apart and KV will
  // not stop both. The second transaction is rejected on chain for a signature fee
  // and nothing else, so this keeps the log quiet rather than protecting funds.
  const lock = `graduating:${mint}`
  if (env.REGISTRY) {
    if (await env.REGISTRY.get(lock)) return { ok: false, reason: 'already under way' }
    await env.REGISTRY.put(lock, '1', { expirationTtl: 120 })
  }

  try {
    const signature = await graduate(client, connection, poolAddress.toBase58(), collector)
    console.log(`graduated on request ${mint}: ${signature}`)
    await announceGraduation(env, record ?? { baseMint: mint, symbol: '?', quoteSymbol: cfg.symbol, quoteMint: cfg.mint, quoteReserve: pool.quoteReserve.toString() })
      .catch((e) => console.error(`telegram graduation: ${e.message}`))
    // Its status just changed; the list is told rather than thrown away.
    await patchLaunches(env, mint, { isMigrated: true, quoteReserve: pool.quoteReserve.toString() })
    return { ok: true, signature }
  } catch (e) {
    console.error(`graduation failed on request for ${mint}: ${e.message}`)
    return { ok: false, reason: e.message }
  }
}

/**
 * The ten-minute sweep stays as the backstop. Before graduation a pool is on no
 * DEX, so in practice every trade comes through our own screens and the call above
 * catches it — but a hand-built swap straight at the DBC program would not ping us,
 * and a curve nobody is watching should still graduate.
 *
 * One pool per run: migration is a heavy transaction and a backlog can wait ten
 * minutes.
 */
async function crankGraduations(env) {
  const collector = await loadCollector(env)
  if (!collector) {
    console.log('graduation keeper skipped: FEE_COLLECTOR_KEY is not set')
    return { skipped: true }
  }

  const [{ Connection }, { DynamicBondingCurveClient }] =
    await Promise.all([import('@solana/web3.js'), import('@meteora-ag/dynamic-bonding-curve-sdk')])
  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const client = new DynamicBondingCurveClient(connection, 'confirmed')

  const { launches } = await readLaunches(env)
  const ready = await readyToGraduate(client, launches)
  if (!ready.length) {
    console.log(`graduation keeper: nothing ready (${launches.length} launches)`)
    return { graduated: 0 }
  }

  const target = ready[0]
  try {
    const signature = await graduate(client, connection, target.pool, collector)
    console.log(`graduated ${target.symbol ?? target.baseMint}: ${signature}`)
    await patchLaunches(env, target.baseMint, { isMigrated: true }) // its status just changed
    return { graduated: 1, pool: target.pool, signature }
  } catch (e) {
    console.error(`graduation failed on ${target.symbol ?? target.pool}: ${e.message}`)
    return { graduated: 0, error: e.message }
  }
}

/**
 * Sweeps the DAO's share of trading fees into the treasury.
 *
 * The program accepts one signer for a claim — the config's fee claimer — so this
 * only runs when FEE_COLLECTOR_KEY holds that key. Without the secret it does
 * nothing and says so: a cron that silently claims nothing is worse than none.
 */
async function sweepFees(env) {
  const collector = await loadCollector(env)
  if (!collector) {
    console.log('fee sweep skipped: FEE_COLLECTOR_KEY is not set')
    return { skipped: true }
  }

  const [{ Connection, PublicKey }, { DynamicBondingCurveClient }] =
    await Promise.all([import('@solana/web3.js'), import('@meteora-ag/dynamic-bonding-curve-sdk')])

  if (collector.publicKey.toBase58() !== FEES.recipient) {
    console.error(`fee sweep aborted: collector ${collector.publicKey.toBase58()} is not the fee claimer ${FEES.recipient}`)
    return { skipped: true, reason: 'wrong key' }
  }

  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const client = new DynamicBondingCurveClient(connection, 'confirmed')
  const { launches } = await readLaunches(env)

  // A claim costs a signature and possibly an account rent; sweeping dust would
  // spend more than it collects.
  const claimable = await pendingPartnerFees(client, launches, { minimum: 1 })
  const done = []
  for (const p of claimable) {
    try {
      const tx = await client.partner.claimPartnerTradingFeeToReceiver({
        feeClaimer: collector.publicKey,
        payer: collector.publicKey,
        pool: new PublicKey(p.pool),
        maxBaseAmount: p.poolState.partnerBaseFee,
        maxQuoteAmount: p.poolState.partnerQuoteFee,
        receiver: new PublicKey(FEES.treasury),
      })
      tx.feePayer = collector.publicKey
      const signature = await sendAndConfirm(connection, tx, [collector])
      done.push({ pool: p.pool, symbol: p.symbol, quote: p.quote, usd: p.usd, signature })
    } catch (e) {
      console.error(`fee sweep failed on ${p.symbol ?? p.pool}: ${e.message}`)
    }
  }

  // Graduated coins keep earning, in a DAMM v2 position rather than the curve.
  // Sweeping only the curve would abandon everything a coin makes after it graduates.
  const { coins } = await readCatalogue(env)
  const prices = new Map(coins.map((c) => [c.mint, c.usdPrice]))
  for (const p of await lpPositions(connection, collector.publicKey.toBase58())) {
    if (!p.feeA && !p.feeB) continue
    const usd = p.feeA * (prices.get(p.tokenA) ?? 0) + p.feeB * (prices.get(p.tokenB) ?? 0)
    if (usd < 1) continue
    try {
      const tx = await buildLpClaim(connection, p, {
        owner: collector.publicKey.toBase58(),
        receiver: FEES.treasury,
        feePayer: collector.publicKey.toBase58(),
      })
      tx.feePayer = collector.publicKey
      const signature = await sendAndConfirm(connection, tx, [collector])
      done.push({ pool: p.pool, symbol: 'graduated', quote: p.feeB, usd, signature })
    } catch (e) {
      console.error(`lp fee sweep failed on ${p.pool}: ${e.message}`)
    }
  }

  console.log(`fee sweep: ${done.length} claim(s), ≈$${done.reduce((t, d) => t + d.usd, 0).toFixed(2)}`)
  if (env.REGISTRY) {
    await env.REGISTRY.put('sweep:last', JSON.stringify({ at: new Date().toISOString(), done }))
  }
  return { swept: done.length }
}

/**
 * Hands each coin's holders the share its creator gave them.
 *
 * Runs on the same hour as the sweep, and needs two keys for one job: the pot signs,
 * because only a vault's shareholder may claim its share, and the collector pays,
 * because paying someone a token they have never held means renting them an account
 * for it. Splitting it that way is what lets the pot hold nothing but other people's
 * money and never need a balance of its own.
 *
 * A coin below the floor is skipped rather than paid — its share stays in the vault,
 * where it keeps accruing and where only its shareholders can reach it. So this key
 * is empty between runs by construction, not by luck.
 */
/** LFOWN's growth figures for 01Resolved (src/lib/growth.mjs), one record kept for good. */
const GROWTH_KEY = 'growth:lfown:v1'

/**
 * Adds every completed UTC day not yet in the growth record. Does nothing until a day
 * has ended since the last run, so the hourly job reads the chain for it once a day.
 *
 * Each coin's trade history is the chart's (chartFor), extended to now; the days after
 * the record's last one are then counted from it and frozen. A run in which some coin's
 * history could not be read writes nothing and the next hour tries again — a day
 * counted short would be wrong for good — unless it has failed all day, when the day
 * is counted from what could be read and the gap logged.
 */
async function refreshGrowth(env) {
  if (!env.REGISTRY) return { skipped: true }
  const { extend, dayOf } = await import('./lib/growth.mjs')
  const yesterday = dayOf(Date.now() / 1000 - 86_400)
  const record = (await env.REGISTRY.get(GROWTH_KEY, 'json')) ?? {}
  if (record.through && record.through >= yesterday) return { upToDate: true }

  const { launches } = await readLaunches(env)
  const { coins } = await readCatalogue(env)
  const prices = new Map(coins.map((c) => [c.mint, c.usdPrice]))
  for (const l of launches) if (!prices.get(l.quoteMint) && l.quoteUsdPrice) prices.set(l.quoteMint, l.quoteUsdPrice)

  const trades = []
  const failed = []
  for (const l of launches) {
    const chart = await chartFor(env, l.baseMint, { fresh: true }).catch((e) => ({ points: [], error: e.message }))
    // Refused (no pool for that mint) is an answer, not a failure to read.
    if ((chart.error && !chart.denied) || chart.stale) failed.push(l.symbol ?? l.baseMint)
    for (const p of chart.points ?? []) trades.push({ t: p.t, quote: p.quote, quoteMint: l.quoteMint, trader: p.trader })
  }
  const lateInDay = new Date().getUTCHours() >= 20
  if (failed.length && !lateInDay) {
    console.error(`growth feed: ${failed.length} coin(s) unreadable, retrying next hour: ${failed.slice(0, 5).join(', ')}`)
    return { retry: failed.length }
  }
  if (failed.length) console.error(`growth feed: counted without ${failed.length} unreadable coin(s): ${failed.join(', ')}`)

  extend(record, trades, prices, yesterday)
  await env.REGISTRY.put(GROWTH_KEY, JSON.stringify(record))
  console.log(`growth feed: through ${record.through}, ${Object.keys(record.days ?? {}).length} days, ${trades.length} trades`)
  return { through: record.through }
}

/**
 * Hands each coin's own transfer fee to its holders.
 *
 * Every coin on a current config withholds FEES.transferFeeBps of each transfer, and
 * only the fee claimer — the collector — can withdraw it (src/lib/transfer-fees.mjs).
 * What it collects is split by FEES.transferFeeSplit: the DAO's part to the treasury,
 * the creator's to the creator (or their fee wallet), the holders' among the holders.
 * Per coin: list its accounts, read what they withhold, and if that is worth paying out
 * (FLOOR_USD at Jupiter's price), harvest it into the mint, withdraw it to the
 * collector, and share it among the holders in the coin, by the same allocation and
 * per-holder floor as the creator-shared fees. Whoever holds on behalf of a pool, and
 * the collector itself, are left out. A coin with nobody over the floor is not
 * collected: its fee stays withheld, where only the collector can reach it, and keeps
 * growing until it is worth handing out.
 *
 * At most PER_RUN coins an hour, the ones not looked at for longest first, so the run's
 * reads stay bounded however many coins there are.
 */
async function collectTransferFees(env) {
  const PER_RUN = 25
  const collector = await loadCollector(env)
  if (!collector || collector.publicKey.toBase58() !== FEES.recipient) {
    console.log('transfer fee payouts skipped: FEE_COLLECTOR_KEY is not the fee claimer')
    return { skipped: true }
  }
  const charging = new Set((await ourConfigs(env)).filter((c) => c.transferFeeBps > 0).map((c) => c.config))
  if (!charging.size) return { coins: 0 }
  const { launches } = await readLaunches(env)
  const due = launches.filter((l) => charging.has(l.config))
  if (!due.length) return { coins: 0 }

  // Oldest look first: a rotating cursor, kept in KV, of when each coin was last read.
  const seen = (await env.REGISTRY?.get('transfer-fees:seen', 'json').catch(() => null)) ?? {}
  due.sort((a, b) => (seen[a.baseMint] ?? 0) - (seen[b.baseMint] ?? 0))
  const batch = due.slice(0, PER_RUN)

  const [{ Connection, PublicKey, Transaction }, { deriveDbcPoolAuthority }, { derivePoolAuthority }, { TOKEN_2022_PROGRAM_ID, getAccount }] = await Promise.all([
    import('@solana/web3.js'), import('@meteora-ag/dynamic-bonding-curve-sdk'), import('@meteora-ag/cp-amm-sdk'), import('@solana/spl-token'),
  ])
  const { tokenAccounts, withheldOf, collectTransactions, splitCollected, sendInstructions } = await import('./lib/transfer-fees.mjs')
  const { payoutInstructions, FLOOR_USD } = await import('./lib/holder-payouts.mjs')
  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  // The treasury holds the DAO's part of every coin from here on: not a holder to pay.
  const custodians = [deriveDbcPoolAuthority().toBase58(), derivePoolAuthority().toBase58(), collector.publicKey.toBase58(), FEES.holderPot, FEES.treasury].filter(Boolean)

  // Each coin's price, in one Jupiter call: what decides whether its fee is worth a run.
  const prices = await fetch(`${JUP.price}?ids=${batch.map((l) => l.baseMint).join(',')}`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
  const done = []
  for (const l of batch) {
    seen[l.baseMint] = Date.now()
    const price = Number(prices?.[l.baseMint]?.usdPrice) || 0
    if (!price) continue
    let claimed = 0n
    let sent = 0n
    try {
      const accounts = await tokenAccounts(env.HELIUS_RPC, l.baseMint)
      const owed = await withheldOf(connection, l.baseMint, accounts)
      if ((Number(owed.total) / 1e6) * price < FLOOR_USD) continue
      const holders = accounts.filter((a) => a.amount > 0n).map((a) => ({ address: a.owner, amount: a.amount }))
      const plan = { holders, pot: collector.publicKey, payer: collector.publicKey, quoteMint: l.baseMint, price,
        exclude: [...custodians, l.pool], tokenProgram: TOKEN_2022_PROGRAM_ID, decimals: 6 }
      // Who would be paid is decided before anything is collected, as for the shared fees:
      // the holders' part of what is withheld has to clear somebody's floor.
      if (!payoutInstructions({ ...plan, amount: splitCollected(owed.total, FEES.transferFeeSplit).holders }).batches.length) continue

      const { txs, destination } = collectTransactions(l.baseMint, owed.toHarvest, collector.publicKey)
      const balance = () => getAccount(connection, destination, 'confirmed', TOKEN_2022_PROGRAM_ID).then((a) => a.amount).catch(() => 0n)
      const before = await balance()
      for (const tx of txs) {
        tx.feePayer = collector.publicKey
        await sendAndConfirm(connection, tx, [collector])
      }
      claimed = (await balance()) - before
      // 50 / 40 / 10 (FEES.transferFeeSplit): the DAO's and the creator's parts in one
      // transaction, then the holders'. The creator is whoever is paid the creator's fees.
      const parts = splitCollected(claimed, FEES.transferFeeSplit)
      const creatorWallet = l.feeWallet ?? l.creator
      const direct = new Transaction()
      if (parts.dao > 0n) direct.add(...sendInstructions(l.baseMint, collector.publicKey, FEES.treasury, parts.dao, collector.publicKey))
      if (parts.creator > 0n && creatorWallet) direct.add(...sendInstructions(l.baseMint, collector.publicKey, creatorWallet, parts.creator, collector.publicKey))
      if (direct.instructions.length) {
        direct.feePayer = collector.publicKey
        await sendAndConfirm(connection, direct, [collector])
        sent += parts.dao + (creatorWallet ? parts.creator : 0n)
      }
      const { batches, payouts, totals } = payoutInstructions({ ...plan, amount: parts.holders + (creatorWallet ? 0n : parts.creator) })
      for (const [i, instructions] of batches.entries()) {
        const tx = new Transaction().add(...instructions)
        tx.feePayer = collector.publicKey
        await sendAndConfirm(connection, tx, [collector])
        sent += totals[i]
      }
      done.push({ symbol: l.symbol, baseMint: l.baseMint, holders: payouts.length, coins: Number(claimed) / 1e6, usd: (Number(claimed) / 1e6) * price,
        dao: Number(parts.dao) / 1e6, creator: Number(parts.creator) / 1e6 })
    } catch (e) {
      console.error(`transfer fee payouts failed on ${l.symbol ?? l.baseMint}: ${e.message}`)
      // Before the withdrawal nothing moved: the fee is still withheld and the next run
      // tries again. After it, what did not go out sits on the collector in the coin, and
      // the next run pays only what it collects itself — so it is written down for a
      // person, with enough to send it on by hand.
      const stranded = claimed - sent
      if (stranded > 0n && env.REGISTRY) {
        const list = (await env.REGISTRY.get('transfer-fees:stranded', 'json').catch(() => null)) ?? []
        list.push({ at: new Date().toISOString(), symbol: l.symbol, baseMint: l.baseMint, amount: stranded.toString(), error: e.message })
        await env.REGISTRY.put('transfer-fees:stranded', JSON.stringify(list.slice(-200)))
      }
    }
  }
  if (env.REGISTRY) {
    await env.REGISTRY.put('transfer-fees:seen', JSON.stringify(seen))
    if (done.length) await env.REGISTRY.put('transfer-fees:last', JSON.stringify({ at: new Date().toISOString(), done }))
  }
  if (done.length) console.log(`transfer fee payouts: ${done.length} coin(s), ≈$${done.reduce((t, d) => t + d.usd, 0).toFixed(2)}`)
  return { paid: done.length }
}

async function distributeToHolders(env) {
  if (!FEES.holderPot) return { skipped: true }
  const pot = await loadHolderPot(env)
  if (!pot) {
    console.log('holder payouts skipped: HOLDER_POT_KEY is not set')
    return { skipped: true }
  }
  if (pot.publicKey.toBase58() !== FEES.holderPot) {
    console.error(`holder payouts aborted: ${pot.publicKey.toBase58()} is not the pot ${FEES.holderPot}`)
    return { skipped: true, reason: 'wrong key' }
  }
  const payer = await loadCollector(env)
  if (!payer) {
    console.log('holder payouts skipped: FEE_COLLECTOR_KEY pays the fees and the account rent')
    return { skipped: true }
  }

  const [{ Connection, PublicKey, Transaction }, { DynamicFeeSharingClient },
    { DynamicBondingCurveClient, deriveDbcPoolAuthority },
    { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction },
    { getUnClaimLpFee, derivePositionNftAccount, derivePoolAuthority: deriveDammV2PoolAuthority }] = await Promise.all([
    import('@solana/web3.js'),
    import('@meteora-ag/dynamic-fee-sharing-sdk'),
    import('@meteora-ag/dynamic-bonding-curve-sdk'),
    import('@solana/spl-token'),
    import('@meteora-ag/cp-amm-sdk'),
  ])
  // An account that does not exist yet holds nothing; the pot's first claim in a given
  // quote coin is what creates it.
  const balanceOf = async (account) => {
    try {
      return BigInt((await connection.getTokenAccountBalance(account)).value.amount)
    } catch (e) {
      if (/could not find account|Invalid param/i.test(e.message)) return 0n
      throw e
    }
  }
  const { pendingHolderFees, snapshotHolders, payoutInstructions, FLOOR_USD } =
    await import('./lib/holder-payouts.mjs')

  const connection = new Connection(env.HELIUS_RPC, 'confirmed')
  const dfs = new DynamicFeeSharingClient(connection, 'confirmed')
  const { launches } = await readLaunches(env)
  const { coins } = await readCatalogue(env)
  const prices = new Map(coins.map((c) => [c.mint, c.usdPrice]))

  // Whoever holds the supply on behalf of a pool rather than on their own behalf.
  // Both are program addresses shared by every pool, so this is two entries, not two
  // per coin — and without them the curve would be paid to hold its own tokens.
  const custodians = [deriveDbcPoolAuthority().toBase58(), deriveDammV2PoolAuthority().toBase58()]

  const dbc = new DynamicBondingCurveClient(connection, 'confirmed')
  const owed = await pendingHolderFees(dfs, connection, launches, {
    potAddress: FEES.holderPot,
    prices,
    readPool: async (address) => (await dbc.state.getPool(new PublicKey(address))).poolState,
    readPools: async (addresses) => {
      const found = new Map()
      for (let i = 0; i < addresses.length; i += 99) {
        const slice = addresses.slice(i, i + 99)
        const pools = await (dbc.state.program ?? dbc.program).account.virtualPool.fetchMultiple(slice.map((a) => new PublicKey(a)))
        pools.forEach((p, j) => { if (p) found.set(slice[j], p.poolState) })
      }
      return found
    },
    // Counted in base units from the position itself: `lpPositions` rounds to display
    // figures, and a payout must not hand out a figure that was rounded to get there.
    positionOf: async (vault, launch) => {
      const entry = (await lpPositions(connection, vault.toBase58()))
        .find((p) => p.tokenA === launch.baseMint || p.tokenB === launch.baseMint)
      if (!entry) return null
      const fee = getUnClaimLpFee(entry.poolState, entry.positionState)
      const quote = entry.tokenB === launch.quoteMint ? fee.feeTokenB : fee.feeTokenA
      return { entry, quoteUnits: BigInt(quote.toString()) }
    },
  })
  const done = []
  for (const o of owed) {
    if (o.usd < FLOOR_USD) continue
    const name = o.launch.symbol ?? o.launch.baseMint
    const quoteMint = new PublicKey(o.launch.quoteMint)
    const from = getAssociatedTokenAddressSync(quoteMint, pot.publicKey, true, new PublicKey(tokenProgramOf(quoteMint)))
    let claimed = 0n
    let sent = 0n
    try {
      // Who would be paid is decided before anything is claimed, because a claim takes
      // the whole share at once. Claiming a pot nobody can be paid from would move it
      // out of the vault — where it is safe and keeps accruing — onto a hot key with
      // nothing to do with it. The snapshot is seconds older than the claim; that is
      // the price of never claiming what cannot be handed out.
      const holders = await snapshotHolders(env.HELIUS_RPC, o.launch.baseMint)
      const plan = {
        holders,
        pot: pot.publicKey,
        payer: payer.publicKey,
        quoteMint: o.launch.quoteMint,
        price: o.price,
        exclude: [...custodians, o.launch.pool].filter(Boolean),
      }
      if (!payoutInstructions({ ...plan, amount: o.amount }).batches.length) {
        console.log(`holder payouts: ${name} has nobody over the floor yet — ${(Number(o.amount) / tokenUnit(o.launch.quoteMint)).toFixed(6)} left in its vault`)
        continue
      }

      // What this claim actually paid, measured rather than assumed. Fees keep accruing
      // between reading the vault and claiming it, so the vault's figure is only a lower
      // bound. And the pot's account for this quote coin is shared by every coin paired
      // with it, so its balance is not this coin's either — the change across this one
      // claim is the only number that is all of this coin's and nothing else.
      const before = await balanceOf(from)
      if (o.needsPull) {
        // Fees reach the vault only when a shareholder pulls them out of the pool. A
        // creator who never claims never pulls, so the pot does — its holders would
        // otherwise be waiting on someone who may never come back.
        //
        // The pull needs a base-token account to exist even though these configs take
        // every fee in the quote token, so nothing ever lands in it. The SDK would rent
        // it with the signer's SOL, and the signer is the pot, which has none. So the
        // collector opens it first, in the same transaction, and the SDK's own
        // idempotent create finds it already there and costs nothing.
        const baseMint = new PublicKey(o.launch.baseMint)
        const receiver = getAssociatedTokenAddressSync(baseMint, payer.publicKey)
        const pull = await dfs.fundByClaimDbcCreatorTradingFee({
          signer: pot.publicKey,
          creator: payer.publicKey,
          feeVault: o.vault,
          poolConfig: new PublicKey(o.launch.config),
          virtualPool: new PublicKey(o.launch.pool),
          virtualPoolState: { poolState: o.poolState },
        })
        const tx = new Transaction()
          .add(createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, receiver, payer.publicKey, baseMint))
          .add(...pull.instructions)
        tx.feePayer = payer.publicKey
        await sendAndConfirm(connection, tx, [payer, pot])
      }
      if (o.position) {
        // After graduation the vault owns the coin's locked position — it was the pool's
        // creator when the pool migrated — and the position's fees are pulled the same
        // way, from DAMM v2. The program checks only the account it pays into the vault,
        // which must be token B; every pool migrated so far has the quote there and
        // collects fees in nothing else. Token A's account must still exist, and the SDK
        // would rent it with the pot's SOL, so the collector opens it first, as above.
        const p = o.position
        const tokenA = p.poolState.tokenAMint
        const receiver = getAssociatedTokenAddressSync(tokenA, payer.publicKey)
        const pull = await dfs.fundByClaimDammV2Fee({
          signer: pot.publicKey,
          owner: payer.publicKey,
          feeVault: o.vault,
          dammV2Pool: new PublicKey(p.pool),
          dammV2Position: new PublicKey(p.position),
          dammV2PositionNftAccount: derivePositionNftAccount(new PublicKey(p.nftMint)),
          dammV2PoolState: p.poolState,
        })
        const tx = new Transaction()
          .add(createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, receiver, payer.publicKey, tokenA))
          .add(...pull.instructions)
        tx.feePayer = payer.publicKey
        await sendAndConfirm(connection, tx, [payer, pot])
      }
      const claim = await dfs.claimUserFee({ feeVault: o.vault, user: pot.publicKey, payer: payer.publicKey })
      claim.feePayer = payer.publicKey
      await sendAndConfirm(connection, claim, [payer, pot])
      claimed = (await balanceOf(from)) - before

      // More money can only keep more holders over the floor, never fewer, so a plan
      // that paid someone on the lower bound still pays someone now.
      const { batches, totals, payouts } = payoutInstructions({ ...plan, amount: claimed })
      let transactions = 0
      for (const [i, instructions] of batches.entries()) {
        const tx = new Transaction().add(...instructions)
        tx.feePayer = payer.publicKey
        await sendAndConfirm(connection, tx, [payer, pot])
        // Counted as each batch lands, so a failure part way through knows exactly how
        // much of this coin's claim never reached anyone.
        sent += totals[i]
        transactions++
      }
      done.push({ symbol: o.launch.symbol, baseMint: o.launch.baseMint, holders: payouts.length,
        quote: Number(claimed) / tokenUnit(o.launch.quoteMint), usd: (Number(claimed) / tokenUnit(o.launch.quoteMint)) * o.price, transactions })
    } catch (e) {
      console.error(`holder payouts failed on ${name}: ${e.message}`)
      // Before the claim, nothing moved: the share is still in the vault and the next
      // hour tries again. After it, whatever did not go out is in the pot — and nothing
      // reads the pot, so it is not coming back on its own. Written down where someone
      // will find it, with enough to send it on by hand.
      const stranded = claimed - sent
      if (stranded > 0n) {
        const record = { at: new Date().toISOString(), symbol: o.launch.symbol, baseMint: o.launch.baseMint,
          quoteMint: o.launch.quoteMint, amount: stranded.toString(), error: e.message }
        console.error(`holder payouts: ${stranded} of ${name}'s claim is stranded in the pot`)
        if (env.REGISTRY) {
          const list = (await env.REGISTRY.get('payouts:stranded', 'json').catch(() => null)) ?? []
          await env.REGISTRY.put('payouts:stranded', JSON.stringify([...list, record].slice(-200)))
        }
      }
    }
  }

  if (done.length) {
    console.log(`holder payouts: ${done.length} coin(s), ${done.reduce((t, d) => t + d.holders, 0)} holder(s), ≈$${done.reduce((t, d) => t + d.usd, 0).toFixed(2)}`)
    if (env.REGISTRY) {
      await env.REGISTRY.put('payouts:last', JSON.stringify({ at: new Date().toISOString(), done }))
    }
  }
  return { paid: done.length }
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function decodeBase58(str) {
  let n = 0n
  for (const c of str) {
    const i = B58.indexOf(c)
    if (i < 0) throw new Error('that secret is neither base58 nor a JSON array')
    n = n * 58n + BigInt(i)
  }
  const bytes = []
  while (n > 0n) { bytes.unshift(Number(n % 256n)); n /= 256n }
  for (const c of str) { if (c !== '1') break; bytes.unshift(0) }
  return Uint8Array.from(bytes)
}

// Chat rooms are Durable Objects, and their class has to be exported from the main module.
export { ChatRoom } from './chat.mjs'

/** The widths /i/<key>?w= answers with a thumbnail; anything else gets the original. */
const THUMB_WIDTHS = [80, 160, 320]

/**
 * A token image shrunk to `width` pixels, as WebP. Made once by the Images binding and
 * kept beside the original in R2 (under thumb/<width>/), so each picture costs one
 * transformation ever. Null when it cannot be made — no binding, the original is gone, or
 * the transformation failed — and the caller serves the original instead.
 */
async function thumbnail(env, ctx, key, width) {
  const thumbKey = `thumb/${width}/${key.replace(/\.\w+$/, '')}.webp`
  const headers = (type) => ({
    'content-type': type,
    'cache-control': 'public, max-age=31536000, immutable',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
  })
  const kept = await env.IMAGES.get(thumbKey)
  if (kept) return new Response(kept.body, { headers: headers('image/webp') })
  if (!env.RESIZE) return null
  const original = await env.IMAGES.get(key)
  if (!original) return null
  try {
    const result = await env.RESIZE.input(original.body)
      .transform({ width, height: width, fit: 'cover' })
      .output({ format: 'image/webp', quality: 80 })
    const bytes = await result.response().arrayBuffer()
    ctx.waitUntil(env.IMAGES.put(thumbKey, bytes, { httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' } }))
    return new Response(bytes, { headers: headers('image/webp') })
  } catch (e) {
    console.error(`thumbnail ${thumbKey} failed: ${e.message}`)
    return null
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)

    // The agent API answers every origin and carries its own limits; the rest of /api
    // is for this site's pages. Loaded only when an agent actually calls.
    if (url.pathname === '/mcp') {
      const { handleMcp } = await import('./mcp.mjs')
      return handleMcp(url, request, env, ctx, { readCatalogue, crankOne, limited })
    }
    if (url.pathname === '/api/agent' || url.pathname.startsWith('/api/agent/')) {
      const { handleAgent } = await import('./agent.mjs')
      return handleAgent(url, request, env, ctx, { readCatalogue, crankOne, limited })
    }

    if (url.pathname.startsWith('/api/')) return handleApi(url, request, env, ctx)

    // A coin's share card, drawn on demand (src/og.mjs).
    if (url.pathname.startsWith('/og/coins/')) {
      const { handleOg } = await import('./og.mjs')
      return handleOg(url, request, env, ctx, (mint) => shareCardInput(env, mint))
    }

    // Uploaded token images.
    if (url.pathname.startsWith('/i/') && env.IMAGES) {
      const key = url.pathname.slice(3)
      // ?w=160: a small WebP copy for the lists, which show artwork 42 to 56 pixels wide.
      const width = Number(url.searchParams.get('w'))
      if (THUMB_WIDTHS.includes(width) && /^[0-9a-f-]{36}\.(png|jpg|webp|gif)$/.test(key)) {
        const thumb = await thumbnail(env, ctx, key, width)
        if (thumb) return thumb
      }
      const object = await env.IMAGES.get(key)
      if (!object) return new Response('not found', { status: 404 })
      const headers = new Headers()
      object.writeHttpMetadata(headers)
      headers.set('etag', object.httpEtag)
      // Token metadata is read by wallets, explorers and aggregators from their own
      // origins — without this the image simply never shows up anywhere.
      headers.set('access-control-allow-origin', '*')
      // The content type is pinned at upload from an allowlist; say so, so no
      // browser decides for itself that a stored file is really HTML.
      headers.set('x-content-type-options', 'nosniff')
      return new Response(object.body, { headers })
    }

    // The launch app is a single page. Real files under /launch (its script, any
    // future chunk) must still be served as themselves — only unknown paths fall
    // through to the shell, so client-side routes survive a reload.
    // The coin list moved to the home page; old links to it land there.
    if (url.pathname === '/coins' || url.pathname === '/coins/') {
      return Response.redirect(new URL(`/${url.search}`, url.origin).toString(), 301)
    }

    for (const section of ['/launch', '/coins', '/creator']) {
      if (url.pathname !== section && !url.pathname.startsWith(`${section}/`)) continue
      if (url.pathname === section || url.pathname === `${section}/`) return shell(section, url, request, env)
      const asset = await env.ASSETS.fetch(request)
      if (asset.status !== 404) return asset
      // A coin's own page carries its own card.
      const tail = url.pathname.slice(section.length + 1)
      if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(tail)) {
        if (section === '/coins') return coinShell(tail, url, request, env)
        if (section === '/creator') return creatorShell(tail, url, request, env)
      }
      return shell(section, url, request, env)
    }

    return env.ASSETS.fetch(request)
  },

  // Keeps the catalogue warm so a visitor never waits on getProgramAccounts.
  async scheduled(event, env, ctx) {
    if (event.cron === FEE_SWEEP) {
      // The sweep first: both spend from the same collector, and LFOwn's own claim
      // failing for want of SOL is a better outcome than a holder's payout failing.
      ctx.waitUntil((async () => {
        await sweepFees(env).catch((e) => console.error(`fee sweep failed: ${e.message}`))
        await distributeToHolders(env).catch((e) => console.error(`holder payouts failed: ${e.message}`))
        await collectTransferFees(env).catch((e) => console.error(`transfer fee payouts failed: ${e.message}`))
        await refreshGrowth(env).catch((e) => console.error(`growth feed failed: ${e.message}`))
      })())
      return
    }
    if (event.cron === WATCH) {
      ctx.waitUntil(watchGraduations(env))
      // Alongside, not after: the watch is mostly waiting on the network, and the
      // search is the only thing here that needs the CPU.
      ctx.waitUntil(refillMintPool(env).catch((e) => console.error(`mint pool refill failed: ${e.message}`)))
      return
    }
    // Everything unrecognised still runs the frequent job, because that is the safe
    // default — but it says so. Editing a schedule in wrangler.jsonc without editing
    // the constant above would otherwise stop the sweep for good, in silence.
    if (event.cron !== CATALOGUE) {
      console.warn(`unrecognised cron ${event.cron}: running the catalogue job. Does it match FEE_SWEEP, WATCH or CATALOGUE in worker.mjs?`)
    }
    ctx.waitUntil((async () => {
      // A catalogue that cannot be built stops nothing else here: when it did, one
      // MetaDAO outage also stopped the launches list, the fee report and graduations.
      try {
        const catalogue = await writeCatalogue(env, await buildCatalogue(env))
        // A stand-in catalogue carries old 24h changes; posting from it would announce stale pumps.
        if (!catalogue.degraded) await announcePumps(env, catalogue).catch((e) => console.error('pump posts failed:', e.message))
      } catch (e) {
        console.error(`catalogue rebuild failed: ${e.message}`)
      }
      if (env.REGISTRY) {
        await freshenLaunches(env).catch((e) => console.error('launches refresh failed:', e.message))
        // Warmed here so that visitors read it rather than build it.
        await buildFeeReport(env).catch((e) => console.error('fee report warm-up failed:', e.message))
      }
      await crankGraduations(env)
    })())
  },
}
