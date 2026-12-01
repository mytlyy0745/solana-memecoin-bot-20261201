// Breadth-first memecoin paper-trading bot for the pumpfun-replay/v2 harness.
//
// Idea, from measuring the kit's dev window (128k events, 1222 coins):
//   - Only ~13% of coins ever 2x within 200 trades, but coins that attract
//     20+ distinct buyers in their first 30 trades 2x about 30% of the time,
//     while coins with fewer than 10 distinct buyers almost never 2x (0/178).
//   - Early price momentum does NOT predict the run: coins up 10% over
//     trades 5..25 2x afterwards 12% of the time, flat coins 14%, coins that
//     dipped first 27%. Chasing green candles loses; breadth wins.
// So this bot enters on buyer breadth (distinct wallets buying), with
// buy-side flow dominance and a cap on how far the price has already run,
// then exits on a take-profit, a trailing stop once it is up, a hard stop,
// and a time exit that frees the slot for the next coin.
//
// The harness speaks agent-fun/replay/v2: it sends a hello line, then one
// batch per slot (the slot's events, marks, fills and account), and this bot
// answers each batch with its orders (at most 16 per batch, buys capped at
// 1% of a coin's real SOL reserve). The bot is fully deterministic: no
// clock, no environment, no randomness — every decision comes from the
// hello seed and the batches the harness delivers, so two runs produce the
// same action log byte for byte.

import type {
  Batch,
  BotState,
  BuyInput,
  OrderInput,
  SellInput,
} from "./vendor/makefun-bot.ts";

export interface Params {
  /** Distinct wallets that must have bought before an entry is considered. */
  minBuyers: number;
  /** The breadth trigger must fire within this many trades of a coin. */
  maxEntryTrades: number;
  /** Minimum trades seen before an entry (avoids one-trade noise). */
  minTrades: number;
  /** Entry price may be at most this many bps above the price at trade 5. */
  maxRunBps: number;
  /** Buy SOL share of the last 20 trades needed at entry (bps of buy+sell). */
  minBuyShareBps: number;
  /** New distinct buyers in the last 10 trades needed at entry. */
  minRecentBuyers: number;
  /** Target stake per coin, in lamports. */
  targetStakeLamports: bigint;
  /** Top positions up toward the target stake over later batches. */
  allowScaleIn: boolean;
  /** Smallest buy worth sending, in lamports (also the guardrail floor). */
  minBuyLamports: bigint;
  /** Sell everything once the price is this many bps above entry. */
  takeProfitBps: number;
  /** At this many bps above entry, sell half and let the rest ride. */
  partialSellBps: number;
  /** Share of the position the partial sale takes, in bps. */
  partialFracBps: number;
  /** Arm the trailing stop once the price is this many bps above entry. */
  trailArmBps: number;
  /** Sell once the price falls this many bps below its peak (after arming). */
  trailDropBps: number;
  /** Sell once the price falls to this many bps of entry. */
  stopLossBps: number;
  /** Slots after entry before the time exit may fire. */
  maxHoldSlots: number;
  /** At the time exit, sell unless the price is above this many bps of entry. */
  timeExitBps: number;
  /** Max slippage for buys and sells, in bps. */
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minBuyers: 27,
  maxEntryTrades: 120,
  minTrades: 12,
  maxRunBps: 12000,
  minBuyShareBps: 5000,
  minRecentBuyers: 2,
  targetStakeLamports: 300_000_000n,
  allowScaleIn: true,
  minBuyLamports: 20_000_000n,
  takeProfitBps: 20000,
  partialSellBps: 13000,
  partialFracBps: 5000,
  trailArmBps: 12000,
  trailDropBps: 500,
  stopLossBps: 9000,
  maxHoldSlots: 1500,
  timeExitBps: 11000,
  buySlippageBps: 1000,
  sellSlippageBps: 3000,
};

const BPS = 10_000;

/** Price of one token in SOL, from a curve's virtual reserves. */
function curvePrice(vq: bigint, vt: bigint): number {
  if (vt === 0n || vq === 0n) return 0;
  return Number(vq) / Number(vt);
}

interface MintTrack {
  trades: number;
  /** Distinct wallets that bought (capped: only the crossing matters). */
  buyers: Set<string>;
  /** Trade index at which each buyer was first seen (for recent breadth). */
  firstSeen: Map<string, number>;
  /** Ring of the last 20 trades: buy SOL / sell SOL, in lamports. */
  windowBuy: bigint;
  windowSell: bigint;
  windowTrades: { buy: boolean; sol: bigint }[];
  /** Price at the 5th trade (0 until there are 5 trades). */
  price5: number;
  price: number;
  /** Slot of the latest trade seen on this coin. */
  lastTradeSlot: number;
  /** Entry decision taken: entered, or skipped for good. */
  decided: boolean;
  /** Trade index at which the breadth trigger fired (-1 until it does). */
  triggerTrade: number;
}

interface PosTrack {
  peak: number;
  entrySlot: number;
  /** The partial sale at partialSellBps has been taken. */
  tookPartial: boolean;
}

function newMintTrack(): MintTrack {
  return {
    trades: 0,
    buyers: new Set<string>(),
    firstSeen: new Map<string, number>(),
    windowBuy: 0n,
    windowSell: 0n,
    windowTrades: [],
    price5: 0,
    price: 0,
    lastTradeSlot: -1,
    decided: false,
    triggerTrade: -1,
  };
}

/**
 * The bot object handed to runBot: onHello runs once before the first
 * batch, onBatch answers every batch with its orders, onDone runs last.
 */
export function createStrategyBot(params: Params = DEFAULT_PARAMS) {
  // Normalize stake sizes: a caller passing plain numbers (JSON) still
  // gets bigints, so bigint arithmetic below never mixes types.
  const p: Params = {
    ...params,
    targetStakeLamports: BigInt(params.targetStakeLamports),
    minBuyLamports: BigInt(params.minBuyLamports),
  };
  params = p;
  const tracks = new Map<string, MintTrack>();
  const posTracks = new Map<string, PosTrack>();

  function track(mint: string): MintTrack {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = newMintTrack();
      tracks.set(mint, t);
    }
    return t;
  }

  function noteTrade(
    mint: string,
    isBuy: boolean,
    user: string,
    solLamports: bigint,
    price: number,
    slot: number,
  ): void {
    const t = track(mint);
    t.trades += 1;
    t.price = price;
    t.lastTradeSlot = slot;
    if (t.trades === 5) t.price5 = price;
    if (isBuy) {
      if (t.buyers.size < 64 && !t.buyers.has(user)) {
        t.buyers.add(user);
        t.firstSeen.set(user, t.trades);
      }
    }
    // Slide the 20-trade flow window.
    t.windowTrades.push({ buy: isBuy, sol: solLamports });
    if (isBuy) t.windowBuy += solLamports;
    else t.windowSell += solLamports;
    if (t.windowTrades.length > 20) {
      const old = t.windowTrades.shift()!;
      if (old.buy) t.windowBuy -= old.sol;
      else t.windowSell -= old.sol;
    }
    // Breadth trigger: first trade where distinct buyers reach the bar.
    if (t.triggerTrade < 0 && t.buyers.size >= params.minBuyers) {
      t.triggerTrade = t.trades;
    }
    if (t.trades > params.maxEntryTrades) t.decided = true;
  }


  function buyShareBps(t: MintTrack): number {
    const total = t.windowBuy + t.windowSell;
    if (total === 0n) return 0;
    return Number((t.windowBuy * BigInt(BPS)) / total);
  }

  /** Distinct buyers first seen in the last 10 trades: breadth still growing. */
  function recentBuyers(t: MintTrack): number {
    const cutoff = t.trades - 10;
    let n = 0;
    for (const at of t.firstSeen.values()) if (at > cutoff) n += 1;
    return n;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingSell = new Set<string>();
    // Coins sold (fully or partially) on this batch: never buy them back
    // in the same reply — that would be churn for fees.
    const soldThisBatch = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") pendingSell.add(p.order.mint);
    }

    // Fold this batch's events into the per-coin tracks. The harness has
    // already applied the batch to `state` (curves, positions, fills), so
    // state.curves holds the latest reserves for pricing.
    for (const e of batch.events) {
      if (e.event === "TradeEvent") {
        const price = curvePrice(
          BigInt(e.virtual_quote_reserves),
          BigInt(e.virtual_token_reserves),
        );
        noteTrade(e.mint, e.is_buy, e.user, BigInt(e.sol_amount), price, e.slot);
      } else if (e.event === "CompleteEvent") {
        const t = tracks.get(e.mint);
        if (t !== undefined) t.decided = true;
        posTracks.delete(e.mint);
      }
    }

    // Drop position tracks for coins no longer held (sold or flattened).
    for (const mint of [...posTracks.keys()]) {
      if (!state.positions.has(mint)) posTracks.delete(mint);
    }

    // 1. Exits first: every held position is judged on its entry price
    // (cost / tokens from the account) against the live curve price.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      if (holding.token_amount === 0n || holding.cost_lamports === 0n) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0) continue;
      const entry = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (entry <= 0) continue;
      let pt = posTracks.get(mint);
      if (pt === undefined) {
        pt = { peak: price, entrySlot: state.slot, tookPartial: false };
        posTracks.set(mint, pt);
      }
      if (price > pt.peak) pt.peak = price;
      const relBps = Math.round((price / entry) * BPS);
      const peakBps = Math.round((pt.peak / entry) * BPS);
      const heldSlots = state.slot - pt.entrySlot;
      let sell: "all" | "half" | null = null;
      if (relBps >= params.takeProfitBps) sell = "all";
      else if (relBps <= params.stopLossBps) sell = "all";
      else if (
        peakBps >= params.trailArmBps &&
        relBps <= peakBps - params.trailDropBps
      ) {
        sell = "all";
      } else if (
        heldSlots >= params.maxHoldSlots &&
        relBps < params.timeExitBps
      ) {
        sell = "all";
      } else if (!pt.tookPartial && relBps >= params.partialSellBps) {
        sell = "half";
      }
      if (sell !== null) {
        const amount =
          sell === "all"
            ? holding.token_amount
            : (holding.token_amount * BigInt(params.partialFracBps)) /
              BigInt(BPS);
        if (amount > 0n) {
          orders.push({
            side: "sell",
            mint,
            token_amount: amount,
            max_slippage_bps: params.sellSlippageBps,
          } as SellInput);
          if (sell === "half") pt.tookPartial = true;
          else pendingSell.add(mint);
          soldThisBatch.add(mint);
        }
      }
    }

    // 2. Scale-ins (when allowed): top held positions up toward the target
    // stake while the price is still near entry, one buy per coin per batch
    // (buys on one coin in one reply share a single size cap, so splitting
    // a buy across orders in the same batch gains nothing).
    for (const [mint, holding] of state.positions) {
      if (!params.allowScaleIn) break;
      if (soldThisBatch.has(mint)) continue;
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let pendingBuy = 0n;
      for (const p of state.pending.values()) {
        if (p.order.side === "buy" && p.order.mint === mint) {
          pendingBuy += BigInt(p.order.quote_lamports);
        }
      }
      const invested = holding.cost_lamports + pendingBuy;
      if (invested >= params.targetStakeLamports) continue;
      const price = curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0) continue;
      const entry =
        holding.cost_lamports > 0n && holding.token_amount > 0n
          ? Number(holding.cost_lamports) / Number(holding.token_amount)
          : price;
      // Pyramid winners only: add only while the price is up at least 20%
      // from entry and fresh buyers are still arriving. Adding to a flat
      // or falling coin just averages down into a loser.
      if (price < entry * 1.2) continue;
      const t = tracks.get(mint);
      if (t === undefined || recentBuyers(t) < 2) continue;
      const cap = state.maxBuyLamports(mint);
      const room = params.targetStakeLamports - invested;
      const amount = cap < room ? cap : room;
      if (amount < params.minBuyLamports) continue;
      if (free < amount + tx) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.buySlippageBps,
      } as BuyInput);
      free -= amount + tx;
    }

    // 3. New entries, in the batch's event order: a coin whose breadth
    // trigger has fired, whose recent flow is buy-dominated and still
    // growing, and whose price has not already run away.
    let slots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= maxOrders || slots <= 0) break;
      const mint = e.mint;
      const t = tracks.get(mint);
      if (t === undefined || t.decided) continue;
      if (t.triggerTrade < 0) continue;
      if (t.trades < params.minTrades) continue;
      if (state.positions.has(mint) || pendingSell.has(mint)) continue;
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.side === "buy" && p.order.mint === mint) {
          pendingBuy = true;
          break;
        }
      }
      if (pendingBuy) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (buyShareBps(t) < params.minBuyShareBps) continue;
      if (recentBuyers(t) < params.minRecentBuyers) continue;
      const price = curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0) continue;
      if (t.price5 > 0 && price > t.price5 * (params.maxRunBps / BPS)) {
        continue;
      }
      const cap = state.maxBuyLamports(mint);
      const amount =
        cap < params.targetStakeLamports ? cap : params.targetStakeLamports;
      if (amount < params.minBuyLamports) continue;
      if (free < amount + tx) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.buySlippageBps,
      } as BuyInput);
      free -= amount + tx;
      slots -= 1;
      t.decided = true;
      if (!posTracks.has(mint)) {
        posTracks.set(mint, {
          peak: price,
          entrySlot: state.slot,
          tookPartial: false,
        });
      }
    }

    return orders;
  }

  function onDone(): void {
    // Nothing to send: the harness flattens what is left on its own.
  }

  return { onBatch, onDone };
}
