// Harbor Carry Crypto — strategy core (pure functions, no I/O).
//
// The race ranks entries by annualized MPPM at gamma = 10 across the UTC
// calendar-day splits of a seven-day window, and only a score above zero
// can take a paid place. Gamma 10 makes one bad day cost far more than a
// symmetric good day earns, so this book stays small, roughly
// dollar-neutral, and spread over every liquid perpetual the venue lists.
//
// Four cross-sectional signals are blended per coin, each scaled by the
// coin's own volatility so a wild altcoin cannot dominate a quiet major:
//   * 24h reversal against BTC — fade yesterday's relative move.
//   * Stretch from the 7-day average price — fade an extended level.
//   * 72h momentum against BTC — a light trend tilt, so the book does
//     not spend the whole week fighting a persistent move.
//   * Funding carry — lean short where longs pay funding, long where
//     shorts pay, when the other signals are close.
//
// Scores are demeaned (dollar neutrality), inverse-volatility weighted,
// then scaled to a fixed gross exposure under a per-name cap. The risk
// layer in bot.ts adds the daily brakes: flatten and sit out the rest of
// the UTC day after a clearly bad day or a comfortably good one.

export interface CoinSeries {
  coin: string;
  /** Hourly closes, oldest first, at least 169 points. */
  closes: number[];
  /** Funding rate per 8 hours as a fraction (0.0001 = 1bp). */
  funding8h: number;
}

export interface RiskConfig {
  /** Target sum of |weight| across the book, as a share of equity. */
  grossExposure: number;
  /** Largest |weight| allowed for one coin. */
  perNameCap: number;
  /** Fraction of the gap to target traded at each daily rebalance. */
  adjustment: number;
  /** Day return at or below which the book flattens for the day. */
  dayStop: number;
  /** Day return at or above which gains are locked in for the day. */
  dayLock: number;
  /** Cumulative return that halves gross exposure for the rest of the race. */
  scaleDownAt: number;
  /** One position losing this share of equity is closed on its own. */
  positionStop: number;
}

export const CONFIG: RiskConfig = {
  grossExposure: 0.3,
  perNameCap: 0.12,
  adjustment: 0.65,
  dayStop: -0.0035,
  dayLock: 0.0045,
  scaleDownAt: -0.008,
  positionStop: -0.0025,
};

/** Liquid perpetual underlyings, verified against the venue listing. */
export const COINS = ["BTC", "ETH", "SOL", "XRP", "NEAR", "HYPE", "ZEC"];

export function perpSymbol(coin: string): string {
  return `${coin}-PERP.HYPERLIQUID`;
}

/** Race order tag: mf1.<first 8 hex of the submitted commit>.<counter>. */
export function orderTag(commit8: string, n: number): string {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error("bad commit8");
  if (!Number.isInteger(n) || n < 1) throw new Error("bad order counter");
  return `mf1.${commit8}.${n}`;
}

const average = (xs: number[]): number =>
  xs.reduce((sum, x) => sum + x, 0) / xs.length;

function spread(xs: number[]): number {
  const m = average(xs);
  return Math.sqrt(average(xs.map((x) => (x - m) * (x - m))));
}

function standardize(xs: number[]): number[] {
  const sd = spread(xs);
  if (sd === 0) return xs.map(() => 0);
  const m = average(xs);
  return xs.map((x) => (x - m) / sd);
}

function changeOver(closes: number[], hours: number): number {
  const last = closes.length - 1;
  return closes[last] / closes[last - hours] - 1;
}

/** Daily volatility from the last 72 hourly log returns, floored at 1%. */
export function dailyVolatility(closes: number[]): number {
  const hourly: number[] = [];
  for (let i = closes.length - 72; i < closes.length; i++) {
    hourly.push(Math.log(closes[i] / closes[i - 1]));
  }
  return Math.max(spread(hourly) * Math.sqrt(24), 0.01);
}

export interface TargetRow {
  coin: string;
  score: number;
  dailyVol: number;
  weight: number;
}

/**
 * Target weights (signed shares of equity). `grossScale` lets the risk
 * layer shrink the whole book without changing the signal mix.
 */
export function targetWeights(
  series: CoinSeries[],
  config: RiskConfig = CONFIG,
  grossScale = 1,
): TargetRow[] {
  const btc = series.find((s) => s.coin === "BTC");
  if (!btc) throw new Error("BTC series is required as the anchor");
  for (const s of series) {
    if (s.closes.length < 169) throw new Error(`${s.coin}: short history`);
    if (s.closes.some((c) => !(c > 0))) throw new Error(`${s.coin}: bad close`);
  }
  const vols = series.map((s) => dailyVolatility(s.closes));
  const reversal = standardize(
    series.map(
      (s, i) => -(changeOver(s.closes, 24) - changeOver(btc.closes, 24)) / vols[i],
    ),
  );
  const momentum = standardize(
    series.map(
      (s, i) => (changeOver(s.closes, 72) - changeOver(btc.closes, 72)) / vols[i],
    ),
  );
  const carry = standardize(series.map((s) => -s.funding8h));
  const rows: TargetRow[] = series.map((s, i) => {
    const weekAverage = average(s.closes.slice(-168));
    const stretch = -Math.tanh((s.closes[s.closes.length - 1] / weekAverage - 1) / 0.04);
    const score =
      0.5 * reversal[i] + 0.35 * stretch + 0.15 * momentum[i] + 0.35 * carry[i];
    return { coin: s.coin, score, dailyVol: vols[i], weight: 0 };
  });

  // Inverse-volatility sizing, demeaned for dollar neutrality.
  const raw = rows.map((r) => Math.tanh(r.score / 1.5) / Math.max(r.dailyVol, 0.015));
  const rawMean = average(raw);
  const centered = raw.map((x) => x - rawMean);
  const grossTarget = config.grossExposure * grossScale;

  // Scale to the gross target, then repeatedly pin any name at the cap
  // and redistribute the remaining gross over the names still free.
  const weights = centered.map(() => 0);
  let free = centered.map((_, i) => i);
  let remaining = grossTarget;
  for (let round = 0; round < rows.length + 1 && free.length > 0; round++) {
    const freeGross = free.reduce((sum, i) => sum + Math.abs(centered[i]), 0);
    if (freeGross === 0) break;
    const pinned: number[] = [];
    for (const i of free) {
      const w = (centered[i] / freeGross) * remaining;
      if (Math.abs(w) > config.perNameCap) {
        weights[i] = Math.sign(w) * config.perNameCap;
        pinned.push(i);
      } else {
        weights[i] = w;
      }
    }
    if (pinned.length === 0) break;
    remaining -= pinned.reduce((sum, i) => sum + Math.abs(weights[i]), 0);
    free = free.filter((i) => !pinned.includes(i));
    if (remaining <= 0) break;
  }
  rows.forEach((row, i) => {
    row.weight = weights[i];
  });
  return rows;
}

/**
 * Signed weight deltas for one rebalance: move `adjustment` of the way
 * from the current book to the targets, skipping dust-sized trades.
 */
export function rebalanceDeltas(
  current: Map<string, number>,
  targets: TargetRow[],
  config: RiskConfig = CONFIG,
  minDelta = 0.0035,
): Map<string, number> {
  const deltas = new Map<string, number>();
  for (const target of targets) {
    const held = current.get(target.coin) ?? 0;
    const delta = config.adjustment * (target.weight - held);
    if (Math.abs(delta) >= minDelta) deltas.set(target.coin, delta);
  }
  return deltas;
}

/** Annualized MPPM at the given gamma over daily split returns. */
export function mppm(dailyReturns: number[], gamma = 10): number {
  if (dailyReturns.length === 0) return 0;
  const terms = dailyReturns.map((r) => (1 + r) ** (1 - gamma));
  return (365 / (1 - gamma)) * Math.log(average(terms)) + 0;
}
