// LFOwn — trading an ownership coin straight against its DAO's own pool.
//
// Every MetaDAO coin has a coin/USDC pool built into its DAO account (the futarchy
// program). Jupiter routes most of these coins, but on 22 Dec 2026 it had no route for
// LFOWN, so a meme paired with it could not be bought or sold for USDC. LFOWN's DAMM v2
// pools are no answer — one-sided positions with nothing to sell into, one of them priced
// six times off the market.
//
// Read from the program's on-chain interface (futarchy 0.6.2) and written out by hand:
// one instruction and four numbers do not justify shipping an SDK to the browser.

import { PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js'
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token'

export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const PROGRAM = new PublicKey('FUTARELBfJfQ8RDGhg1wdhddq1odMAJUePHFuBYfUxKq')
const DAO_DISCRIMINATOR = 'a3092f1f3455c531'
// sha256("global:spot_swap"), first eight bytes.
const SPOT_SWAP = Uint8Array.from([167, 97, 12, 231, 237, 78, 166, 251])

/**
 * The coins Jupiter does not route, and the DAO account that holds each one's pool. ACCRUE
 * and BASKET have no route either, but their pools were empty on 22 Dec 2026.
 */
const DAOS = {
  '5gDnzAC4EEFmTjFzFjHUXS7wx5Cdvi2NTKGZT61meta': '5bRGZaeQoZaXziwaL9fwiybHCTAU8geYqd9sQf9RTTVR', // LFOWN
}

/** The coin being traded when one side is USDC and the other has a pool here, else null. */
export function daoCoin(inMint, outMint) {
  const coin = inMint === USDC ? outMint : outMint === USDC ? inMint : null
  return coin && DAOS[coin] ? coin : null
}

// Taken from what goes in, before the constant-product step. Measured against the program.
const FEE_BPS = 50n

/** The pool's live reserves and vaults, decoded from the DAO account. */
async function loadPool(connection, coin) {
  const dao = new PublicKey(DAOS[coin])
  const info = await connection.getAccountInfo(dao)
  const d = info?.data
  if (!d || !info.owner.equals(PROGRAM) || [...d.subarray(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('') !== DAO_DISCRIMINATOR) {
    throw new Error('Could not read the pool for that coin.')
  }
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength)
  // After the discriminator, an enum: 0 is the spot pool alone; 1, while a proposal is being
  // decided, is the spot pool followed by its pass and fail markets. A pool is a 100-byte
  // price oracle, two reserves and two fee balances.
  const POOL = 132
  const spot = 9
  const after = spot + POOL * (d[8] === 0 ? 1 : 3) + 16 // u128 total liquidity
  const key = (at) => new PublicKey(d.subarray(at, at + 32))
  const pool = {
    dao,
    quoteReserves: view.getBigUint64(spot + 100, true),
    baseReserves: view.getBigUint64(spot + 108, true),
    baseMint: key(after), quoteMint: key(after + 32), baseVault: key(after + 64), quoteVault: key(after + 96),
  }
  if (d[8] > 1 || pool.baseMint.toBase58() !== coin || pool.quoteMint.toBase58() !== USDC) throw new Error('Could not read the pool for that coin.')
  return pool
}

/** Prices `amountIn` raw units, exact-in. Both sides of these pools have 6 decimals. */
export async function quoteDao(connection, { inMint, outMint, amountIn, slippageBps }) {
  const coin = daoCoin(inMint, outMint)
  const pool = await loadPool(connection, coin)
  const selling = inMint === coin
  const [x, y] = selling ? [pool.baseReserves, pool.quoteReserves] : [pool.quoteReserves, pool.baseReserves]
  if (!x || !y) throw new Error('The pool for that coin is empty right now.')
  const net = (amountIn * (10_000n - FEE_BPS)) / 10_000n
  const out = (net * y) / (x + net)
  return {
    pool, selling, amountIn, out,
    minimumOut: (out * BigInt(10_000 - slippageBps)) / 10_000n,
    // How far the fill is from the price before it, the fee aside.
    impactPct: net > 0n ? (1 - Number(x) / Number(x + net)) * 100 : 0,
  }
}

/** The swap for that quote, unsigned. Makes the receiving account if it is missing. */
export async function buildDaoSwap(connection, { pool, selling, amountIn, minimumOut }, owner) {
  const user = new PublicKey(owner)
  const ata = (mint) => getAssociatedTokenAddressSync(mint, user)
  const base = ata(pool.baseMint)
  const quote = ata(pool.quoteMint)
  const data = new Uint8Array(8 + 8 + 1 + 8)
  data.set(SPOT_SWAP, 0)
  const view = new DataView(data.buffer)
  view.setBigUint64(8, amountIn, true)
  data[16] = selling ? 1 : 0
  view.setBigUint64(17, minimumOut, true)
  const [eventAuthority] = PublicKey.findProgramAddressSync([new TextEncoder().encode('__event_authority')], PROGRAM)
  const w = (pubkey) => ({ pubkey, isSigner: false, isWritable: true })
  const r = (pubkey) => ({ pubkey, isSigner: false, isWritable: false })
  const [out, outMint] = selling ? [quote, pool.quoteMint] : [base, pool.baseMint]
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(user, out, user, outMint),
    new TransactionInstruction({
      programId: PROGRAM,
      keys: [w(pool.dao), w(base), w(quote), w(pool.baseVault), w(pool.quoteVault),
        { pubkey: user, isSigner: true, isWritable: false }, r(TOKEN_PROGRAM_ID), r(eventAuthority), r(PROGRAM)],
      data: globalThis.Buffer ? globalThis.Buffer.from(data) : data,
    }),
  )
  tx.feePayer = user
  tx.recentBlockhash = (await connection.getLatestBlockhash('confirmed')).blockhash
  return tx
}
