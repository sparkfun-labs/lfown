// LFOwn — trading a coin after it graduates, straight against its DAMM v2 pool.
//
// Until 21 Dec 2026 a graduated coin was traded through Jupiter, which routed it over
// this same pool. Then Jupiter started answering TOKEN_NOT_TRADABLE for every LFOwn
// meme, and a graduated coin had no way to trade on the site at all. The pool itself
// never stopped working: it is Meteora's DAMM v2 program, priced by the SDK's own
// maths from the pool account, the same way the curve is priced before graduation.
//
// Takes a connection rather than making one, so the coin page (through the Worker's
// RPC proxy) and a Node check script run exactly the same code.

import { PublicKey } from '@solana/web3.js'
import { unpackMint } from '@solana/spl-token'
import { CpAmm, SwapMode, calculateTransferFeeExcludedAmount } from '@meteora-ag/cp-amm-sdk'
import { deriveDammV2PoolAddress, DAMM_V2_MIGRATION_FEE_ADDRESS, MigrationFeeOption } from '@meteora-ag/dynamic-bonding-curve-sdk'
import BN from 'bn.js'

const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'

/**
 * The DAMM v2 pool a DBC pool graduated into. The migration derives it from the DAMM
 * config its DBC config's fee option names, and the two mints — nothing is stored.
 */
export function dammPoolAddress(pool, config) {
  const dammConfig = DAMM_V2_MIGRATION_FEE_ADDRESS[Number(config.migrationFeeOption ?? MigrationFeeOption.FixedBps100)]
  return deriveDammV2PoolAddress(dammConfig, pool.baseMint, config.quoteMint)
}

/**
 * The pool, both mints as their token programs see them, and the epoch. The mints are
 * read rather than assumed: a meme from a transfer-fee config (since 24 Oct 2026) is
 * Token-2022 with a 2% fee on every transfer, the pair may be Token-2022 too (PUMP, a
 * stock), and a quote that ignored either would promise more than lands.
 *
 * One read of the pool, one of both mints, one for the epoch. Given what an earlier
 * call returned, only the pool is read again: it moves with every trade, the mints and
 * the epoch's fee do not (a transfer fee changes at most once an epoch, and these are
 * immutable).
 */
export async function loadDamm(connection, { pool, config }, previous = null) {
  const cp = new CpAmm(connection)
  const address = previous?.address ?? dammPoolAddress(pool, config)
  const poolState = await cp.fetchPoolState(address).catch(() => null)
  if (!poolState) throw new Error('Could not find the pool this coin graduated into.')
  if (previous) return { ...previous, poolState }

  const [infos, epoch] = await Promise.all([
    connection.getMultipleAccountsInfo([poolState.tokenAMint, poolState.tokenBMint]),
    connection.getEpochInfo('confirmed'),
  ])
  const side = (mint, info) => {
    if (!info) throw new Error(`Mint ${mint.toBase58()} is missing.`)
    return { mint, program: info.owner, decoded: unpackMint(mint, info, info.owner) }
  }
  return {
    address,
    poolState,
    a: side(poolState.tokenAMint, infos[0]),
    b: side(poolState.tokenBMint, infos[1]),
    currentEpoch: epoch.epoch,
  }
}

/** Only a Token-2022 mint can carry a transfer fee; the SDK reads it from the mint. */
const feeInfo = (s, currentEpoch) => (s.program.toBase58() === TOKEN_2022 ? { mint: s.decoded, currentEpoch } : undefined)

/**
 * The "point" the pool's fee schedule and activation are measured in: a slot or a unix
 * time, whichever the pool was opened with. Not the SDK's getCurrentPoint, which asks
 * the node for a block time — a call the site's RPC proxy does not allow, and a clock
 * a few seconds off changes nothing on a pool that activated months ago.
 */
async function currentPoint(connection, poolState) {
  return Number(poolState.activationType) === 0
    ? new BN(await connection.getSlot('confirmed'))
    : new BN(Math.floor(Date.now() / 1000))
}

/**
 * Prices an exact-in trade of `amountIn` raw units. `sellingBase` sells the coin for its
 * pair. Transfer fees are taken on both legs: what the pool receives is the amount sent
 * less the input mint's fee, and `outputAmount` is what reaches the wallet after the
 * output mint's.
 */
export async function quoteDamm(connection, damm, { baseMint, amountIn, sellingBase, slippageBps = 100 }) {
  const { poolState, a, b, currentEpoch } = damm
  const baseIsA = poolState.tokenAMint.equals(baseMint)
  const [input, output] = sellingBase === baseIsA ? [a, b] : [b, a]
  const cp = new CpAmm(connection)
  const result = cp.getQuote2({
    inputTokenMint: input.mint,
    slippage: slippageBps, // basis points, whatever the type's name suggests
    currentPoint: await currentPoint(connection, poolState),
    poolState,
    inputTokenInfo: feeInfo(input, currentEpoch),
    outputTokenInfo: feeInfo(output, currentEpoch),
    tokenADecimal: a.decoded.decimals,
    tokenBDecimal: b.decoded.decimals,
    hasReferral: false,
    swapMode: SwapMode.ExactIn,
    amountIn: new BN(amountIn.toString()),
  })
  // The SDK keeps outputAmount as the pool's figure, before the output mint's transfer
  // fee, and works minimumAmountOut from the figure after it. The one to show is what
  // reaches the wallet.
  const outInfo = feeInfo(output, currentEpoch)
  const out = outInfo
    ? calculateTransferFeeExcludedAmount(result.outputAmount, outInfo.mint, currentEpoch).amount
    : result.outputAmount
  return {
    out: BigInt(out.toString()),
    minimumOut: BigInt(result.minimumAmountOut?.toString() ?? '0'),
    // The SDK's priceImpact compares the fill with the spot price, so it counts the pool's
    // fee as impact and a 1%-fee pool never shows under 1%. What moves the price is the
    // swap itself: on liquidity this deep the fill is at the geometric mean of the prices
    // before and after, so the impact is how far the square root of the price moved.
    impactPct: Math.abs(Number((BigInt(result.nextSqrtPrice.toString()) * 1_000_000n) / BigInt(poolState.sqrtPrice.toString())) / 1e6 - 1) * 100,
  }
}

/**
 * The swap, unsigned, for `owner` to sign. Creates whichever token accounts are missing
 * and wraps and unwraps SOL when SOL is the pair — the SDK adds those itself.
 */
export async function buildDammSwap(connection, damm, { owner, baseMint, amountIn, minimumOut, sellingBase }) {
  const { address, poolState, a, b } = damm
  const baseIsA = poolState.tokenAMint.equals(baseMint)
  const [input, output] = sellingBase === baseIsA ? [a, b] : [b, a]
  const payer = new PublicKey(owner)
  const cp = new CpAmm(connection)
  return cp.swap2({
    payer,
    pool: address,
    inputTokenMint: input.mint,
    outputTokenMint: output.mint,
    tokenAMint: a.mint,
    tokenBMint: b.mint,
    tokenAVault: poolState.tokenAVault,
    tokenBVault: poolState.tokenBVault,
    tokenAProgram: a.program,
    tokenBProgram: b.program,
    referralTokenAccount: null,
    poolState,
    swapMode: SwapMode.ExactIn,
    amountIn: new BN(amountIn.toString()),
    minimumAmountOut: new BN(minimumOut.toString()),
  })
}
