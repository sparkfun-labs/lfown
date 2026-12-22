// LFOwn — SOL or USDC in and out of a coin Jupiter will not touch.
//
// Since 21 Dec 2026 Jupiter answers TOKEN_NOT_TRADABLE for every meme launched here,
// while still routing nearly all of the coins they are paired with. So the site makes the
// trip itself, through the pair:
//
//   buy    SOL/USDC → pair on Jupiter, then pair → coin in the coin's own pool
//   sell   coin → pair in the coin's own pool, then pair → SOL/USDC on Jupiter
//
// Two transactions, so two signatures: what the first really returns is only known once it
// lands, and the second is sized on that. If the second does not happen, the person holds
// the pair — a real coin, never something stranded — and the error says how much of it
// (`received`), so the screen can offer to finish.
//
// The pool's functions are passed in rather than imported, so a Node check script runs
// exactly this code.

import { quoteSwap, buildSwapTx, confirm, rawBalanceOf, GAS_RESERVE, NATIVE_SOL } from './funding.js'

const toPair = (pay, pair, uiAmount) => ({ inMint: pay.mint, inDecimals: pay.decimals, outMint: pair.mint, outDecimals: pair.decimals, uiAmount })
const fromPair = (pay, pair, uiAmount) => ({ inMint: pair.mint, inDecimals: pair.decimals, outMint: pay.mint, outDecimals: pay.decimals, uiAmount })

/**
 * Prices the whole trip. `floor` is the least the second step may return: each step's 1%
 * allowance, stacked. Taken in proportion, which is on the careful side — a smaller amount
 * going into a pool never gets a worse price than a larger one.
 */
export async function planTwoStep({ side, uiAmount, pay, pair, quotePool }) {
  const base = { side, pay, pair, uiAmount }
  const empty = { ...base, out: 0, floor: 0, impactPct: 0 }
  if (side === 'buy') {
    const first = await quoteSwap(toPair(pay, pair, uiAmount))
    if (!first.out) return empty
    const second = await quotePool({ amountIn: first.out, sellingBase: false })
    return {
      ...base, first, out: second.out,
      floor: second.minimumOut * (first.minimumOut / first.out),
      impactPct: first.impactPct + (second.impactPct ?? 0),
      // A curve about to fill takes only part of what is offered; the rest stays as the pair.
      leftover: Math.max(0, first.out - second.consumed),
    }
  }
  const first = await quotePool({ amountIn: uiAmount, sellingBase: true })
  if (!first.out) return empty
  const second = await quoteSwap(fromPair(pay, pair, first.out))
  return {
    ...base, first, out: second.out,
    floor: second.minimumOut * (first.minimumOut / first.out),
    impactPct: (first.impactPct ?? 0) + second.impactPct,
    leftover: 0,
  }
}

const moved = () => Object.assign(new Error('The price moved while the first step was landing.'), { code: 'PRICE_MOVED' })

/** What the first step really brought in, read from the wallet rather than from its quote. */
async function arrived(connection, owner, pair, before) {
  const native = pair.mint === NATIVE_SOL
  // The node answering this read can be a moment behind the one that confirmed the swap.
  for (let i = 0; i < 12; i++) {
    const after = await rawBalanceOf(connection, owner, pair.mint, { native }).catch(() => 0n)
    if (after > before) {
      // SOL also pays for the second step, so some of it has to stay behind.
      const spendable = native ? after - BigInt(GAS_RESERVE.trade * 1e9) : after
      const got = after - before < spendable ? after - before : spendable
      return got > 0n ? Number(got) / 10 ** pair.decimals : 0
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return 0
}

/** Pair → SOL/USDC, never for less than `floor`. Resolves with the signature once it lands. */
export async function pairToPay({ connection, wallet, pay, pair, uiAmount, floor, say, step = '' }) {
  let priced = await quoteSwap(fromPair(pay, pair, uiAmount))
  if (priced.out < floor) throw moved()
  if (priced.minimumOut < floor) {
    const slippageBps = Math.max(1, Math.floor((1 - floor / priced.out) * 10_000))
    priced = await quoteSwap({ ...fromPair(pay, pair, uiAmount), slippageBps })
    if (priced.out < floor) throw moved()
  }
  // Jupiter tries the swap against the wallet as its own node sees it, and that node can be
  // a moment behind: the pair that landed a second ago is not there yet. Asked again, not
  // reported as a failure.
  let tx
  for (let attempt = 0; !tx; attempt++) {
    try {
      tx = await buildSwapTx(priced.quote, wallet.address)
    } catch (e) {
      if (e?.code !== 'WOULD_FAIL' || attempt >= 3) throw e
      await new Promise((r) => setTimeout(r, 1500))
    }
  }
  say?.(`${step}waiting for your signature on ${pair.symbol} → ${pay.symbol}…`)
  const signature = await wallet.signAndSend(tx, connection)
  say?.(`${step}swapping ${pair.symbol} into ${pay.symbol}…`)
  await confirm(connection, signature)
  return signature
}

/**
 * Makes the trip. `refresh` re-reads the pool, because the first step takes long enough for
 * others to have traded. Anything that goes wrong after the first step has landed is thrown
 * with `received`: how much of the pair the wallet now holds because of it.
 */
export async function runTwoStep({ plan, coin, connection, wallet, quotePool, buildPool, refresh, say }) {
  const { side, pay, pair, uiAmount } = plan
  const native = pair.mint === NATIVE_SOL
  const before = await rawBalanceOf(connection, wallet.address, pair.mint, { native })

  say?.('Step 1 of 2 — building the swap…')
  let tx
  if (side === 'buy') {
    // Quoted again: the one on screen may be minutes old by the time the button is pressed.
    const fresh = await quoteSwap(toPair(pay, pair, uiAmount))
    if (fresh.out < plan.first.minimumOut) throw new Error(`The price of ${pair.symbol} moved — enter the amount again for a new quote.`)
    tx = await buildSwapTx(fresh.quote, wallet.address)
  } else {
    tx = await buildPool({ owner: wallet.address, amountIn: uiAmount, minimumOut: plan.first.minimumOut, sellingBase: true })
  }
  const [from, to] = side === 'buy' ? [pay.symbol, pair.symbol] : [coin.symbol, pair.symbol]
  say?.(`Step 1 of 2 — waiting for your signature on ${from} → ${to}…`)
  const first = await wallet.signAndSend(tx, connection)
  say?.(`Step 1 of 2 — swapping ${from} into ${to}…`)
  await confirm(connection, first)

  let received = 0
  try {
    received = await arrived(connection, wallet.address, pair, before)
    if (!received) {
      throw new Error(`Step 1 went through, but the ${pair.symbol} it brought in could not be read yet — ${
        side === 'buy' ? `choose ${pair.symbol} above to finish the buy` : `it is in your wallet, ready to swap to ${pay.symbol}`}`)
    }
    // Less than the first step's own minimum only when SOL was kept back for gas.
    const floor = plan.floor * Math.min(1, received / plan.first.minimumOut)

    say?.('Step 2 of 2 — pricing…')
    if (side === 'sell') {
      return await pairToPay({ connection, wallet, pay, pair, uiAmount: received, floor, say, step: 'Step 2 of 2 — ' })
    }
    await refresh?.()
    const priced = await quotePool({ amountIn: received, sellingBase: false })
    if (!(priced.out >= floor)) throw moved()
    const buy = await buildPool({
      owner: wallet.address, amountIn: received, minimumOut: Math.max(priced.minimumOut, floor), sellingBase: false,
    })
    say?.(`Step 2 of 2 — waiting for your signature on ${pair.symbol} → ${coin.symbol}…`)
    const second = await wallet.signAndSend(buy, connection)
    say?.(`Step 2 of 2 — buying ${coin.symbol}…`)
    await confirm(connection, second)
    return second
  } catch (e) {
    // Sent but unseen: it may still land, so nobody is invited to send it twice.
    if (e?.code !== 'UNCONFIRMED') e.received = received
    throw e
  }
}

