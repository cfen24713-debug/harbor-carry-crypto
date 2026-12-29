// Harbor Carry Crypto — live paper-trading runner for predicted.gg.
//
// One invocation does one idempotent tick and exits; a scheduler calls it
// every 15 minutes. A tick reads the account, enforces the daily brakes,
// rebalances once per UTC day (plus the initial entry), and flattens
// ahead of the race deadline. Nothing here can move real money: the
// venue is a paper market and the only orders allowed are market orders
// on the seven allow-listed crypto perpetuals, each tagged
// mf1.<commit8>.<n> so the entry can be scored.
//
// Environment: PREDICTED_API_KEY (never logged), COMMIT8 (first 8 hex of
// the submitted commit), STATE_PATH (journal file, kept outside the
// repo), LIVE=1 to actually send orders. Without LIVE=1 the tick is a
// dry run that prints its plan and sends nothing.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  COINS,
  CONFIG,
  orderTag,
  perpSymbol,
  rebalanceDeltas,
  targetWeights,
  type CoinSeries,
} from "./strategy.ts";

const VENUE = "https://predicted.gg";
const MARKET_DATA = "https://www.okx.com";
const RACE_END = process.env.RACE_END_ISO ?? "2027-01-04T21:54:00Z";
const FLATTEN_AT = process.env.FLATTEN_AT_ISO ?? "2027-01-04T21:00:00Z";
const LIVE = process.env.LIVE === "1";
const COMMIT8 = process.env.COMMIT8 ?? "";
const STATE_PATH = process.env.STATE_PATH ?? "state/harbor-carry.json";
const MIN_NOTIONAL = 250;
const MAX_ORDER_SHARE = 0.2; // stay well under the venue's 25% order cap

/** Venue quantity steps per coin, verified against the instrument list. */
const QTY_STEP: Record<string, number> = {
  BTC: 0.00001,
  ETH: 0.0001,
  SOL: 0.01,
  XRP: 1,
  NEAR: 0.1,
  HYPE: 0.01,
  ZEC: 0.01,
};

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- state

interface JournalEntry {
  tag: string;
  symbol: string;
  side: string;
  qty: string;
  reason: string;
  outcome: string | null;
}

interface BotState {
  startEquity: number;
  dayKey: string;
  dayStartEquity: number;
  haltedDay: string | null;
  lastRebalanceDay: string | null;
  nextOrderN: number;
  journal: JournalEntry[];
}

function loadState(startEquity: number, today: string): BotState {
  if (existsSync(STATE_PATH)) {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as BotState;
  }
  return {
    startEquity,
    dayKey: today,
    dayStartEquity: startEquity,
    haltedDay: null,
    lastRebalanceDay: null,
    nextOrderN: 1,
    journal: [],
  };
}

function saveState(state: BotState): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STATE_PATH);
}

// ---------------------------------------------------------------- venue

interface Position {
  symbol: string;
  qty: string;
  avg_cost: string;
  mark_price?: string;
  market_value?: string;
  unrealized_pnl?: string;
}

class Venue {
  private key: string;
  constructor(key: string) {
    if (!key) throw new Error("PREDICTED_API_KEY is not set");
    this.key = key;
  }

  async call(method: string, path: string, body?: unknown): Promise<any> {
    let failure: unknown = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(`${VENUE}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.key}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        const text = await res.text();
        const parsed = text ? safeJson(text) : null;
        if (res.ok) return parsed;
        if ((res.status === 429 || res.status === 503) && attempt < 3) {
          const wait = Number(res.headers.get("retry-after") ?? 5);
          await sleep(Math.min(Math.max(wait, 1), 60) * 1000);
          continue;
        }
        throw new Error(
          `${method} ${path} -> ${res.status} ${parsed?.code ?? ""} ${parsed?.message ?? text.slice(0, 200)}`,
        );
      } catch (err) {
        if (err instanceof Error && err.message.includes(" -> ")) throw err;
        failure = err;
        if (attempt < 3) await sleep(1000 * 2 ** attempt);
      }
    }
    throw failure instanceof Error ? failure : new Error("venue request failed");
  }

  account(): Promise<any> {
    return this.call("GET", "/v1/account");
  }

  async positions(): Promise<Position[]> {
    const body = await this.call("GET", "/v1/positions");
    return (body.items ?? []) as Position[];
  }

  async orders(query: string): Promise<any[]> {
    const body = await this.call("GET", `/v1/orders?${query}`);
    return body.items ?? [];
  }

  /** Market order on an allow-listed perpetual, tagged for scoring. The
   *  tag doubles as the idempotency key: a retried send replays the
   *  first order instead of doubling it. */
  placePerp(tag: string, symbol: string, side: "buy" | "sell", qty: string): Promise<any> {
    if (!COINS.some((coin) => perpSymbol(coin) === symbol)) {
      throw new Error(`refusing symbol outside the allow-list: ${symbol}`);
    }
    if (!/^mf1\.[0-9a-f]{8}\.\d+$/.test(tag)) {
      throw new Error(`refusing untagged order id: ${tag}`);
    }
    return this.call("POST", "/v1/orders", {
      client_order_id: tag,
      symbol,
      asset_class: "crypto",
      side,
      qty,
      type: "market",
      time_in_force: "gtc",
    });
  }
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ market data

async function okx(path: string): Promise<any[]> {
  const res = await fetch(`${MARKET_DATA}${path}`, {
    headers: { "User-Agent": "harbor-carry-crypto/1.0" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`market data ${path} -> HTTP ${res.status}`);
  const body: any = await res.json();
  if (body.code !== "0" || !Array.isArray(body.data)) {
    throw new Error(`market data ${path} -> code ${body.code}`);
  }
  return body.data;
}

/** Hourly closes for one coin, oldest first, with gap and sanity checks.
 *  A stale or broken series must never reach the strategy. */
async function hourlyCloses(coin: string, hours = 200): Promise<number[]> {
  const byTime = new Map<number, number>();
  let after: string | null = null;
  while (byTime.size < hours) {
    const q = new URLSearchParams({
      instId: `${coin}-USDT-SWAP`,
      bar: "1H",
      limit: "100",
    });
    if (after) q.set("after", after);
    const rows = await okx(`/api/v5/market/history-candles?${q}`);
    if (rows.length === 0) break;
    for (const row of rows) byTime.set(Number(row[0]), Number(row[4]));
    after = String(rows[rows.length - 1][0]);
  }
  const sorted = [...byTime.entries()].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i][0] - sorted[i - 1][0] > 2 * 3600_000) {
      throw new Error(`${coin}: hourly candle gap`);
    }
  }
  const closes = sorted.slice(-hours).map(([, close]) => close);
  if (closes.length < 169) throw new Error(`${coin}: only ${closes.length} closes`);
  return closes;
}

async function fetchSeries(): Promise<{ series: CoinSeries[]; prices: Map<string, number> }> {
  const series: CoinSeries[] = [];
  const prices = new Map<string, number>();
  for (const coin of COINS) {
    const [closes, fundingRows, tickerRows] = await Promise.all([
      hourlyCloses(coin),
      okx(`/api/v5/public/funding-rate?instId=${coin}-USDT-SWAP`),
      okx(`/api/v5/market/ticker?instId=${coin}-USDT-SWAP`),
    ]);
    const funding8h = Number(fundingRows[0]?.fundingRate);
    const last = Number(tickerRows[0]?.last);
    if (!Number.isFinite(funding8h)) throw new Error(`${coin}: bad funding rate`);
    if (!(last > 0)) throw new Error(`${coin}: bad ticker`);
    series.push({ coin, closes, funding8h });
    prices.set(coin, last);
  }
  return { series, prices };
}

// ------------------------------------------------------------------ tick

function roundQty(coin: string, qty: number): string {
  const step = QTY_STEP[coin];
  const rounded = Math.floor(qty / step) * step;
  const decimals = Math.max(0, -Math.floor(Math.log10(step)));
  return rounded.toFixed(decimals);
}

class Tick {
  private venue: Venue;
  private state: BotState;

  constructor(venue: Venue, state: BotState) {
    this.venue = venue;
    this.state = state;
  }

  /** Never reuse a counter the venue has already seen, and settle any
   *  journal entry whose outcome a crash left unrecorded. */
  async reconcile(): Promise<void> {
    const recent = await this.venue.orders("limit=200");
    const pattern = new RegExp(`^mf1\\.${COMMIT8}\\.(\\d+)$`);
    let highest = 0;
    for (const order of recent) {
      const match = pattern.exec(order.client_order_id ?? "");
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    if (highest >= this.state.nextOrderN) {
      this.state.nextOrderN = highest + 1;
      saveState(this.state);
    }
    for (const entry of this.state.journal) {
      if (entry.outcome) continue;
      const found = await this.venue.orders(
        `client_order_id=${encodeURIComponent(entry.tag)}&limit=10`,
      );
      entry.outcome = found.length
        ? `reconciled:${found[0].status}`
        : "reconciled:not-at-venue";
      saveState(this.state);
    }
    log("reconciled", { nextOrderN: this.state.nextOrderN });
  }

  private async send(
    coin: string,
    side: "buy" | "sell",
    qty: string,
    reason: string,
  ): Promise<void> {
    const tag = orderTag(COMMIT8, this.state.nextOrderN++);
    const entry: JournalEntry = {
      tag,
      symbol: perpSymbol(coin),
      side,
      qty,
      reason,
      outcome: null,
    };
    this.state.journal = [...this.state.journal.slice(-199), entry];
    saveState(this.state);
    if (!LIVE) {
      entry.outcome = "dry-run";
      saveState(this.state);
      log("dry-run-order", { tag, symbol: entry.symbol, side, qty, reason });
      return;
    }
    try {
      const result = await this.venue.placePerp(tag, entry.symbol, side, qty);
      const order = result.order;
      entry.outcome = `${order.status}:filled=${order.filled_qty}:fees=${order.fees}`;
      log("order", {
        tag,
        symbol: entry.symbol,
        side,
        qty,
        status: order.status,
        filledQty: order.filled_qty,
        fees: order.fees,
        reason,
      });
    } catch (err) {
      entry.outcome = `error:${String(err).slice(0, 200)}`;
      log("order-error", { tag, symbol: entry.symbol, detail: String(err).slice(0, 300) });
    }
    saveState(this.state);
  }

  async flatten(positions: Position[], reason: string): Promise<void> {
    for (const pos of positions) {
      const qty = Number(pos.qty);
      if (qty === 0) continue;
      const coin = pos.symbol.split("-")[0];
      if (!COINS.includes(coin)) {
        log("flatten-skip-unknown", { symbol: pos.symbol });
        continue;
      }
      await this.send(coin, qty > 0 ? "sell" : "buy", pos.qty.replace("-", ""), reason);
    }
  }

  private async rebalance(equity: number, positions: Position[]): Promise<void> {
    const { series, prices } = await fetchSeries();
    const cumulative = equity / this.state.startEquity - 1;
    const grossScale = cumulative <= CONFIG.scaleDownAt ? 0.5 : 1;
    const targets = targetWeights(series, CONFIG, grossScale);
    const current = new Map<string, number>();
    for (const pos of positions) {
      const coin = pos.symbol.split("-")[0];
      const value =
        pos.market_value !== undefined
          ? Number(pos.market_value)
          : Number(pos.qty) * Number(pos.mark_price ?? pos.avg_cost);
      current.set(coin, (current.get(coin) ?? 0) + value / equity);
    }
    const deltas = rebalanceDeltas(current, targets, CONFIG);
    log("rebalance-plan", {
      equity,
      grossScale,
      targets: targets.map((t) => ({
        coin: t.coin,
        score: Number(t.score.toFixed(3)),
        weight: Number(t.weight.toFixed(4)),
      })),
      deltas: Object.fromEntries(
        [...deltas].map(([coin, d]) => [coin, Number(d.toFixed(4))]),
      ),
    });
    for (const [coin, deltaWeight] of deltas) {
      const price = prices.get(coin);
      if (!price) continue;
      const notional = Math.min(
        Math.abs(deltaWeight) * equity,
        MAX_ORDER_SHARE * equity,
      );
      if (notional < MIN_NOTIONAL) continue;
      const qty = roundQty(coin, notional / price);
      if (Number(qty) <= 0) continue;
      await this.send(coin, deltaWeight > 0 ? "buy" : "sell", qty, "daily-rebalance");
    }
    this.state.lastRebalanceDay = this.state.dayKey;
    saveState(this.state);
  }

  async run(): Promise<void> {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const account = await this.venue.account();
    const equity = Number(account.equity);
    const positions = await this.venue.positions();
    const state = this.state;

    if (state.dayKey !== today) {
      state.dayKey = today;
      state.dayStartEquity = equity;
      state.haltedDay = null;
      saveState(state);
      log("new-utc-day", { today, dayStartEquity: equity });
    }
    const dayReturn = equity / state.dayStartEquity - 1;
    const grossNotional = positions.reduce(
      (sum, p) => sum + Math.abs(Number(p.market_value ?? 0)),
      0,
    );
    log("snapshot", {
      equity,
      dayReturn: Number(dayReturn.toFixed(5)),
      cumulativeReturn: Number((equity / state.startEquity - 1).toFixed(5)),
      positions: positions.length,
      grossNotional: Math.round(grossNotional),
      feesTotal: account.fees_total,
      haltedDay: state.haltedDay,
    });

    if (now >= new Date(FLATTEN_AT)) {
      if (positions.length > 0) await this.flatten(positions, "pre-deadline-flatten");
      else log("flat-confirmed", { raceEnd: RACE_END });
      return;
    }
    if (state.haltedDay === today) return;

    // Daily brakes first: they need no market data and protect the
    // MPPM score from both a bad day and giving back a good one.
    if (dayReturn <= CONFIG.dayStop || dayReturn >= CONFIG.dayLock) {
      log("daily-brake", { dayReturn: Number(dayReturn.toFixed(5)) });
      await this.flatten(positions, dayReturn < 0 ? "day-stop" : "day-lock");
      state.haltedDay = today;
      saveState(state);
      return;
    }
    for (const pos of positions) {
      const pnl = Number(pos.unrealized_pnl ?? 0);
      const coin = pos.symbol.split("-")[0];
      if (pnl < CONFIG.positionStop * equity && COINS.includes(coin)) {
        log("position-stop", { coin, pnl });
        await this.send(
          coin,
          Number(pos.qty) > 0 ? "sell" : "buy",
          pos.qty.replace("-", ""),
          "position-stop",
        );
      }
    }

    const minutesIntoDay = now.getUTCHours() * 60 + now.getUTCMinutes();
    const due =
      state.lastRebalanceDay !== today &&
      (state.lastRebalanceDay === null || minutesIntoDay >= 10);
    if (due) {
      try {
        await this.rebalance(equity, await this.venue.positions());
      } catch (err) {
        // Market-data failure: hold the book and retry next tick. The
        // brakes above already ran without external data.
        log("rebalance-failed", { detail: String(err).slice(0, 300) });
      }
    }
  }
}

async function main(): Promise<void> {
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    throw new Error("COMMIT8 must be the first 8 hex chars of the submitted commit");
  }
  const venue = new Venue(process.env.PREDICTED_API_KEY ?? "");
  const account = await venue.account();
  const today = new Date().toISOString().slice(0, 10);
  const state = loadState(Number(account.equity), today);
  const tick = new Tick(venue, state);
  if (process.argv.includes("--status")) {
    const positions = await venue.positions();
    const recent = await venue.orders("limit=50");
    console.log(JSON.stringify({ account, positions, recentOrders: recent }, null, 2));
    return;
  }
  await tick.reconcile();
  if (process.argv.includes("--flatten")) {
    await tick.flatten(await venue.positions(), "manual-flatten");
    return;
  }
  log("tick-start", { live: LIVE, commit8: COMMIT8, equity: account.equity });
  await tick.run();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
