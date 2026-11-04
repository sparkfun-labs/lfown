// LFOwn — shared constants.
// No secrets here: the RPC url arrives from the environment (.dev.vars locally,
// `wrangler secret put HELIUS_RPC` in production) and never reaches the client.

/** MetaDAO futarchy AMM. Every ownership coin has a spot pool owned by this program. */
export const FUTARCHY_AMM = 'FUTARELBfJfQ8RDGhg1wdhddq1odMAJUePHFuBYfUxKq'

/** Pool layout, established by locating known pubkeys inside a live pool account. */
export const POOL = {
  size: 1205,
  baseOffset: 157,        // base mint
  quoteOffset: 189,       // quote mint
  quoteVaultOffset: 253,  // token account holding the pool's USDC
  sliceLength: 128,       // covers all three from baseOffset
}

export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

export const JUP = {
  tokens: 'https://lite-api.jup.ag/tokens/v2/search',
  price: 'https://lite-api.jup.ag/price/v3',
  quote: 'https://lite-api.jup.ag/swap/v1/quote',
}

/** Every coin launched here has 6 decimals, and so does every MetaDAO ownership coin. */
export const COIN_DECIMALS = 6

/**
 * Backing coins that are not MetaDAO ownership coins, listed by hand.
 *
 * MetaDAO's market API decides which ownership coins are offered; a coin backed by
 * something other than a futarchy treasury never appears there, so it is named here
 * instead. Each one says what backs it, because "treasury" would be the wrong word.
 *
 * `decimals` is the reason this list exists at all as code rather than data: every
 * amount of a backing coin that crosses a curve, a fee vault or a payout is scaled by
 * it, and a wrong figure misprices trades a thousandfold. `referencePrice` stands in
 * only while the coin has no market for Jupiter to price; once it trades, the market
 * price wins.
 */
/**
 * The thematics a meme can be paired in. Every MetaDAO ownership coin is in `ownership`;
 * a coin listed by hand below names its own. The first is the default tab.
 */
const ALL_THEMES = [
  { id: 'ownership', label: 'Ownership coins', short: 'Ownership', pairedWith: 'ownership coins',
    blurb: 'MetaDAO ownership coins: a treasury behind every pair, run by futarchy.' },
  { id: 'spark', label: 'Spark', short: 'Spark', pairedWith: 'Spark coins',
    blurb: 'Ownership coins launched by Spark. Each one is also under Ownership coins.' },
  { id: 'solana', label: 'Solana Majors', short: 'Solana Majors', pairedWith: 'Solana Majors',
    blurb: 'The coins Solana grew up on. Pair your meme with the ones you already hold.' },
  { id: 'dino', label: 'Dinosaurs', short: 'Dino', pairedWith: 'a dinosaur',
    blurb: 'Coins backed by a real fossil. One Triceratops so far.' },
  // Hidden until it goes live: no tab, and its coins stay out of the catalogue — so out of
  // the agent API and of create-config too. Delete the flag to open it.
  { id: 'preipo', hidden: true, label: 'Pre-IPO', short: 'Pre-IPO', pairedWith: 'pre-IPO companies',
    blurb: 'Shares of companies before they list, from PreStocks: Anthropic, OpenAI, Anduril, Neuralink, Polymarket.' },
  { id: 'stocks', label: 'Stocks', short: 'Stocks', pairedWith: 'stocks',
    blurb: 'Tokenized shares: SpaceX, Tesla, the S&P 500, Nvidia, Meta. Pair your meme with a stock.' },
]
/** The thematics on show; one marked `hidden` is kept out of every page and listing. */
export const THEMES = ALL_THEMES.filter((t) => !t.hidden)
export const isHiddenTheme = (id) => ALL_THEMES.some((t) => t.id === id && t.hidden)
export const themeOf = (coin) => coin?.theme ?? 'ownership'

/**
 * Coins a thematic gathers on top of their own. Spark's launches are MetaDAO ownership
 * coins like any other, so they stay under Ownership coins and show under Spark too.
 * Listed by mint: a ticker anyone can copy.
 */
export const ALSO_IN = {
  spark: [
    '2HPNEWcxDDnLhdSmfsNPf6TC1byJXPNj6mczqY5ymeta', // DRAWUP
    '5Xg5fq7PgLNafbgXYfpWNmPhYpkSMEAqb7SPeHNdmeta', // KREW
    '5FtV5gisCyCqJHsiCne4pX2r6d2YPRF9Kcfx2DKvmeta', // PREDICT
    '31hoVYavdrwYVcbWoZtXpUvf84D5Zroqai2wSnkAmeta', // ACCRUE
    '5gDnzAC4EEFmTjFzFjHUXS7wx5Cdvi2NTKGZT61meta', // LFOWN
    '2rNBaMg5VAr1aMNCwAPdDZVgzzdTaNDebUnNqPFNmeta', // BASKET
    'JCvQTE37BG4Ybn5nC7yWkFRpd2ACLaVyxM7KMM1mmeta', // COPE
  ],
}

/** Every thematic a coin (or a coin's mint) shows under: its own, then any that gather it. */
export function themesOf(coin) {
  const mint = typeof coin === 'string' ? coin : coin?.mint
  return [...(typeof coin === 'string' ? [] : [themeOf(coin)]), ...Object.keys(ALSO_IN).filter((id) => ALSO_IN[id].includes(mint))]
}
export const inTheme = (coin, id) => themesOf(coin).includes(id)

/**
 * Ownership coins just raised on MetaDAO, pinned to the top of their tab with a "New"
 * badge until `until`. Before the coin trades (it is not in MetaDAO's market API yet)
 * the catalogue shows this entry instead, marked as opening at `opens`, an ISO time.
 * Once it trades the market's own figures replace it, and the treasury floor does not
 * apply while it is spotlit: a raise's treasury can read zero for its first hours.
 */
export const SPOTLIGHT = [
  {
    mint: 'syQqkspvb2PRr1meJ5pJDmhgxwc4hUou2TMjjrTmeta',
    symbol: 'GANG',
    name: 'The Syndicate',
    icon: 'https://imagedelivery.net/HYEnlujCFMCgj6yA728xIw/04ae395c-2943-46fd-dc40-33cf775a9200/public',
    // The raise closes and the coin starts trading on 11 Oct 2026, 22:45 at UTC+5.
    opens: '2026-10-11T17:45:00Z',
    until: '2026-10-25',
  },
  {
    mint: '5Xg5fq7PgLNafbgXYfpWNmPhYpkSMEAqb7SPeHNdmeta',
    symbol: 'KREW',
    name: 'MimiKrew',
    icon: 'https://imagedelivery.net/HYEnlujCFMCgj6yA728xIw/aec66fc8-2e91-4787-7422-819ff3e6ba00/public',
    // 13 Oct 2026, 22:00 at UTC+5; the raise sold at $0.002 a token.
    opens: '2026-10-13T17:00:00Z',
    until: '2026-10-27',
  },
  {
    mint: '2HPNEWcxDDnLhdSmfsNPf6TC1byJXPNj6mczqY5ymeta',
    symbol: 'DRAWUP',
    name: 'DRAWUP',
    icon: 'https://imagedelivery.net/HYEnlujCFMCgj6yA728xIw/36b3ed40-a1e4-4258-9659-17d4ecc47800/public',
    // 20 Oct 2026, 18:15 at UTC+5.
    opens: '2026-10-20T13:15:00Z',
    until: '2026-11-03',
  },
  {
    mint: 'GYYCX5q47qDU7ctwCjZv7KKgW2L3788f4vtdR3Kjmeta',
    symbol: 'POKER',
    name: 'The Inner Table',
    icon: 'https://imagedelivery.net/HYEnlujCFMCgj6yA728xIw/2ea7f24b-3211-46e6-f65a-f1de3a647400/public',
    // The raise closed 24 Oct 2026 at 22:30 UTC+5; $150k for 38.8% of 25.8M: $0.015 a token.
    opens: '2026-10-24T17:30:00Z',
    until: '2026-11-07',
  },
  {
    mint: '95XVMy1tQcn4gsxu88JiCCw6k5oLJ74xhbAa7Gr3meta',
    symbol: 'ORENDAL',
    name: 'Orendal',
    icon: 'https://imagedelivery.net/HYEnlujCFMCgj6yA728xIw/ef07a3cd-617d-455a-3d86-f7cd36c8b500/public',
    // Trading opens 24 Oct 2026 at 22:00 UTC; $20k for 38.8% of 25.8M: $0.002 a token.
    opens: '2026-10-24T22:00:00Z',
    until: '2026-11-07',
  },
  {
    mint: 'JCvQTE37BG4Ybn5nC7yWkFRpd2ACLaVyxM7KMM1mmeta',
    symbol: 'COPE',
    name: 'Cope',
    icon: 'https://imagedelivery.net/HYEnlujCFMCgj6yA728xIw/5bae58e1-5e94-4987-6362-563961172700/public',
    // Funded 3 Nov 2026, trading since 18:24 UTC; $50k for 38.8% of 25.8M: $0.005 a token.
    opens: '2026-11-03T18:24:00Z',
    until: '2026-11-17',
  },
]

export const EXTRA_QUOTES = [
  {
    mint: 'DeatoN4UYU2B658Lh4ZV1VXy1u2ros32UEwnAtCRv4nB',
    symbol: 'TRCH1',
    name: 'Deaton',
    decimals: 9,
    theme: 'dino',
    // What contributors paid per token: $660,000 raised for ~950,000 TRCH1.
    referencePrice: 0.6947,
    icon: 'https://gateway.irys.xyz/9kC4VBpTGcwokbvMpBQsEMDgZrp2xFgSFKiRF21D8zvH',
    featured: true,
    backing: {
      kind: 'dinosaur',
      label: 'A Triceratops skull',
      detail: 'Triceratops prorsus · Hell Creek, ~66M years · 1% of supply = 1% of Deaton',
      usd: 600_000,
      raised: 660_000,
      project: 'Jurassic Finance',
      url: 'https://app.jurassic.finance/',
    },
  },
  // Solana Majors. No backing to name: each is priced by its market, which Jupiter reads.
  // `opens` keeps a pair announced but not launchable until its config is open, the
  // day it goes live; the catalogue still lists it so the script can open it.
  { mint: 'So11111111111111111111111111111111111111112', symbol: 'SOL', name: 'Solana', decimals: 9, theme: 'solana', opens: '2026-10-09', native: true },
  // PUMP is a Token-2022 mint (transfer hook extension, no hook set) that Meteora has badged
  // for DBC; every amount of it moves through the Token-2022 program, transfer_checked.
  // Its icon is kept here: the one Jupiter lists sits on ipfs.io, which answers 429.
  // No holder share: Meteora's fee-sharing program refuses any Token-2022 mint carrying
  // a transfer hook extension (InvalidMint, "Mint is not supported"), and unlike DBC and
  // DAMM v2 it has no badge to make an exception. Its memes pay the creator directly.
  { mint: 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn', symbol: 'PUMP', name: 'Pump', decimals: 6, theme: 'solana', opens: '2026-10-09', token2022: true, holderShare: false, icon: 'https://letsfuckingown.fun/assets/quotes/pump.png' },
  { mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', symbol: 'JUP', name: 'Jupiter', decimals: 6, theme: 'solana', opens: '2026-10-09' },
  { mint: 'METvsvVRapdj9cFLzq4Tr43xK4tAjQfwX76z3n6mWQL', symbol: 'MET', name: 'Meteora', decimals: 6, theme: 'solana', opens: '2026-10-09' },
  // BONK has 5 decimals. DBC's SDK types quote decimals as 6–9, but the program takes the
  // quote's decimals from its mint and a 5-decimal quote ran end to end on devnet (8 Oct).
  { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'BONK', name: 'Bonk', decimals: 5, theme: 'solana', opens: '2026-10-09' },
  // Collector Crypt: tokenized trading cards. A plain SPL mint, so its memes share with
  // holders like any ownership coin's. Its icon is kept here: Jupiter's sits on a slow CDN.
  { mint: 'CARDSccUMFKoPRZxt5vt3ksUbxEFEcnZ3H2pd3dKxYjp', symbol: 'CARDS', name: 'Collector Crypt', decimals: 6, theme: 'solana', icon: 'https://letsfuckingown.fun/assets/quotes/cards.png' },
  // Stocks: the five largest xStocks (Backed Finance) by market cap, Oct 2026. Token-2022
  // mints with 8 decimals that Meteora has badged for DBC and DAMM v2. Their extensions —
  // a permanent delegate, pausing, a transfer hook slot (no program set), a scaled UI
  // amount — put them out of the fee-sharing program's reach, as PUMP is: no holder share.
  // The scaled amount's multiplier sits within 1.006 of 1, too little to matter to a tier.
  { mint: 'Xs3oZwbHvqis4NYcf4YKWmEia2eC84wSiVrcYcTqpH8', symbol: 'SPCXx', name: 'SpaceX xStock', decimals: 8, theme: 'stocks', token2022: true, holderShare: false, icon: 'https://xstocks-metadata.backed.fi/logos/tokens/SPCXx.png' },
  { mint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', symbol: 'TSLAx', name: 'Tesla xStock', decimals: 8, theme: 'stocks', token2022: true, holderShare: false, icon: 'https://xstocks-metadata.backed.fi/logos/tokens/TSLAx.png' },
  { mint: 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W', symbol: 'SPYx', name: 'SP500 xStock', decimals: 8, theme: 'stocks', token2022: true, holderShare: false, icon: 'https://xstocks-metadata.backed.fi/logos/tokens/SPYx.png' },
  { mint: 'XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ', symbol: 'MSTRx', name: 'MicroStrategy xStock', decimals: 8, theme: 'stocks', token2022: true, holderShare: false, icon: 'https://xstocks-metadata.backed.fi/logos/tokens/MSTRx.png' },
  { mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', symbol: 'NVDAx', name: 'NVIDIA xStock', decimals: 8, theme: 'stocks', token2022: true, holderShare: false, icon: 'https://xstocks-metadata.backed.fi/logos/tokens/NVDAx.png' },
  // Meta Platforms, issued by Backpack Securities and live through Sunrise. Same make as an
  // xStock (Token-2022, a permanent delegate, pausing, an empty transfer-hook slot), badged
  // for DBC and DAMM v2, 6 decimals. Its own ticker is META, which is MetaDAO's here: every
  // lookup by symbol (?quote=, the agent API) would find one or the other, and a meme
  // "paired with META" would not say which. So it is listed as METAs.
  { mint: 'METAaH6MMZZgy2CTEJq3QdNi7AFVTV3NxHFBfFgLEDd', symbol: 'METAs', name: 'Meta Platforms', decimals: 6, theme: 'stocks', token2022: true, holderShare: false, icon: 'https://letsfuckingown.fun/assets/quotes/meta-stock.svg' },
  // Pre-IPO: the five most liquid PreStocks, Oct 2026. Token-2022, 9 decimals, badged for
  // DBC and DAMM v2, and each charges a 1% transfer fee with a live fee authority — which
  // the first configs refused as a quote and create_config2 takes. Their other extensions
  // (a permanent delegate, pausing, confidential transfers) keep them out of the
  // fee-sharing program, as the stocks are: no holder share of the trading fee, though
  // the coins' own transfer fee still goes to holders.
  { mint: 'Pren1FvFX6J3E4kXhJuCiAD5aDmGEb7qJRncwA8Lkhw', symbol: 'ANTHROPIC', name: 'Anthropic', decimals: 9, theme: 'preipo', token2022: true, holderShare: false, icon: 'https://www.prestocks.com/logos/anthropic.png' },
  { mint: 'PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF', symbol: 'OPENAI', name: 'OpenAI', decimals: 9, theme: 'preipo', token2022: true, holderShare: false, icon: 'https://www.prestocks.com/logos/openai.png' },
  { mint: 'PresTj4Yc2bAR197Er7wz4UUKSfqt6FryBEdAriBoQB', symbol: 'ANDURIL', name: 'Anduril', decimals: 9, theme: 'preipo', token2022: true, holderShare: false, icon: 'https://www.prestocks.com/logos/anduril.png' },
  { mint: 'PrekqLJvJ3qVdXmBGDiexvwUTF4rLFDa6HWS4HJbw9S', symbol: 'NEURALINK', name: 'Neuralink', decimals: 9, theme: 'preipo', token2022: true, holderShare: false, icon: 'https://www.prestocks.com/logos/neuralink.png' },
  { mint: 'Pre8AREmFPtoJFT8mQSXQLh56cwJmM7CFDRuoGBZiUP', symbol: 'POLYMARKET', name: 'Polymarket', decimals: 9, theme: 'preipo', token2022: true, holderShare: false, icon: 'https://www.prestocks.com/logos/polymarket.png' },
]

/** Decimals of a coin LFOwn deals in: listed by hand above, or the 6 everything else has. */
export function tokenDecimals(mint) {
  const key = typeof mint === 'string' ? mint : mint?.toBase58?.()
  return EXTRA_QUOTES.find((q) => q.mint === key)?.decimals ?? COIN_DECIMALS
}

/** Raw units in one whole token of `mint`. */
export const tokenUnit = (mint) => 10 ** tokenDecimals(mint)

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
/** The token program a coin LFOWN deals in moves through: Token-2022 for the few listed so. */
export function tokenProgramOf(mint) {
  const key = typeof mint === 'string' ? mint : mint?.toBase58?.()
  return EXTRA_QUOTES.find((q) => q.mint === key)?.token2022 ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM
}

/** Whether a meme paired with this coin can share its fees with holders (see PUMP above). */
export function holdersCanShare(mint) {
  const key = typeof mint === 'string' ? mint : mint?.toBase58?.()
  return EXTRA_QUOTES.find((q) => q.mint === key)?.holderShare !== false
}

/** Exit sizes we price on every quote asset, in USD. Shown to the user, never used to gate. */
export const EXIT_SIZES = [1_000, 5_000, 25_000]

/**
 * A DAO whose treasury is spent has nothing backing a pair. The floor is low on
 * purpose — it excludes the drained ones (LOYAL sits at $1) without turning into
 * a judgement on how big a treasury has to be.
 */
export const MIN_TREASURY_USD = 10

/**
 * A launch graduates when the curve has taken in this much of the backing coin,
 * and that threshold lives in the shared DBC config — so it is a tier chosen when
 * LFOwn opens a coin, not a number a creator types. The raise is also the entire
 * liquidity of the pool the launch graduates into, which is why the smallest tier
 * is still meaningful money. StonkFun solves the same problem by deriving the
 * raise from a pricing endpoint rather than letting anyone pass a raw amount.
 */
export const TIERS = [
  { id: 'starter',  usd: 5_000,  label: 'Starter'  },
  { id: 'standard', usd: 15_000, label: 'Standard' },
  { id: 'serious',  usd: 50_000, label: 'Serious'  },
]

/**
 * Every fee a coin charges is shared the same way: 50% to the LFOWN DAO, 40% to the
 * coin's holders, 10% to its creator — after Meteora's cut of the trading fee.
 *
 *   trading fee   0.5% on the curve and 0.5% on the graduated pool. The config gives the
 *                 DAO half (creatorSharePct 50) and the creator half goes to the coin's
 *                 fee vault, which splits it 40 holders / 10 creator (holderPct 40).
 *   transfer fee  2% of every transfer (Token-2022), withheld for `recipient`, which the
 *                 hourly run splits 50/40/10 itself (transferFeeSplit).
 *
 * A pair the fee-sharing program refuses (PUMP, the stocks) has no vault: its creator
 * keeps the whole creator half of the trading fee.
 *
 * Both the rate and the recipient live inside each DBC config, which is immutable.
 * Changing either means creating new configs — see `scripts/create-config.mjs`.
 * Configs opened before this rate existed still charge what they were opened with,
 * which is why the launch screen reads the fee back from KV rather than from here.
 */
export const FEES = {
  /**
   * The config's fee claimer — the only account the program lets authorise a claim,
   * and it must sign. The DAO treasury is a futarchy PDA, off the ed25519 curve, so
   * no key for it exists and it can never sign one: putting it here would mean a
   * governance proposal per claim. A collector signs instead.
   *
   * That key is worth more than one sweep's fees. It is written into every config,
   * which cannot be changed afterwards, and after a graduation it holds LFOwn's
   * locked position in the coin's pool — a transferable NFT. Losing it means losing
   * the partner's share of every curve opened so far and the graduated income of
   * every coin already graduated. It can never reach the treasury, which only ever
   * receives. See the README on where to keep it.
   */
  recipient: '38A38w6Y4ZTnBY2vB9DcaPfzpWPRfs9tJYqami9tohwx',

  /**
   * Where the money ends up. Receiving needs no signature, so this is the DAO
   * treasury itself — claims land there directly, never in the collector.
   */
  treasury: 'A1XGC7uJtLcBb7oa7Q6DJtkBFriPrBGLDtSMiD2gNUHm',

  /**
   * The transfer fee every coin launched on a current config charges, in basis points:
   * Token-2022's TransferFeeConfig, withheld on every transfer, the curve's included. It
   * is fixed for good (no fee authority, before or after graduation), and what it
   * withholds is collected by `recipient` and shared out by `transferFeeSplit`. Configs
   * opened before this (SDK 1.x) mint SPL coins with no fee; their coins keep trading.
   */
  transferFeeBps: 200,

  /**
   * Where a creator's holders' share waits before it is handed out.
   *
   * A creator can give part of their own half to the people holding the coin. That
   * part cannot be paid to holders by the fee-sharing program itself — it pays at
   * most five fixed addresses and a coin's holders are a crowd that changes with
   * every trade — so it is paid to this one address, per coin, and shared out from
   * there by the hourly payout, `distributeToHolders` in `src/worker.mjs`.
   *
   * It has to be an address whose key is held, because claiming from a vault needs
   * its shareholder to sign. Keep it separate from `recipient`: what lands here is
   * owed to other people, and mixing it with LFOwn's own fees makes "how much is
   * ours" a question nobody can answer from chain.
   *
   * Empty means the launch screen does not offer the choice at all, and every launch
   * behaves exactly as it did before.
   */
  holderPot: '4m1faNte7icFoFeALXdqvZ9njGRAHGMm37QL7SoFGHcU',

  /** The curve's trading fee, in basis points, and the graduated DAMM v2 pool's. */
  totalBps: 50,
  migratedPoolFeeBps: 50,
  /** The creator's half of the trading fee; the DAO takes the rest. */
  creatorSharePct: 50,
  /** Of the 50 shares after the DAO's, the holders' — fixed for every launch: 40 + 10 creator. */
  holderPct: 40,
  /** How the hourly run hands out what the transfer fee collected, in percent. */
  transferFeeSplit: { dao: 50, holders: 40, creator: 10 },
}

/**
 * Cloudflare Web Analytics — visitors, page views, referrers, countries. No cookies,
 * so no consent banner, and nothing about a visitor leaves Cloudflare.
 *
 * This token is meant to sit in public HTML; it identifies the site, not the account,
 * and is useless to anyone who finds it. Empty means the beacon is simply not written
 * into the pages — the site works exactly as before.
 *
 * Where to get it: Cloudflare dashboard → Analytics & Logs → Web Analytics →
 * Add a site → letsfuckingown.fun. Paste the token here and run `npm run build`.
 */
export const CF_BEACON_TOKEN = ''

/** What a config opened before the fee was recorded in KV actually charges. */
export const LEGACY_FEE_BPS = 100

/**
 * Meteora keeps this share of every trading fee before the rest is split between
 * the creator and the partner. It is a constant in their program, not something a
 * config can set, so a "50/50 split" is 50/50 of what is left — not of the fee.
 */
export const PROTOCOL_CUT_PCT = 20

/** The three ways a trading fee of `bps` actually lands, in basis points. */
export function feeBreakdown(bps, creatorSharePct = FEES.creatorSharePct) {
  const protocol = (bps * PROTOCOL_CUT_PCT) / 100
  const shared = bps - protocol
  return {
    protocol,
    creator: (shared * creatorSharePct) / 100,
    partner: (shared * (100 - creatorSharePct)) / 100,
  }
}
