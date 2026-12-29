import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COINS,
  CONFIG,
  mppm,
  orderTag,
  rebalanceDeltas,
  targetWeights,
  type CoinSeries,
} from "../src/strategy.ts";

/** Deterministic synthetic hourly series with a drift and a wave. */
function series(coin: string, seed: number, drift: number): CoinSeries {
  const closes: number[] = [];
  let price = 100 + seed * 17;
  for (let hour = 0; hour < 200; hour++) {
    const wave = Math.sin((hour + seed * 31) / 9) * 0.004;
    const noise = Math.sin(hour * 12.9898 + seed * 78.233) * 0.003;
    price *= 1 + drift + wave + noise;
    closes.push(price);
  }
  return { coin, closes, funding8h: (seed - 3) * 0.00004 };
}

function sampleBook(): CoinSeries[] {
  return COINS.map((coin, i) => series(coin, i + 1, (i - 3) * 0.00004));
}

test("target book is dollar-neutral, capped, and at the gross target", () => {
  const rows = targetWeights(sampleBook());
  const net = rows.reduce((sum, r) => sum + r.weight, 0);
  const gross = rows.reduce((sum, r) => sum + Math.abs(r.weight), 0);
  assert.ok(Math.abs(net) < 0.02, `net weight ${net} should be near zero`);
  assert.ok(
    Math.abs(gross - CONFIG.grossExposure) < 0.01,
    `gross ${gross} should match the target`,
  );
  for (const row of rows) {
    assert.ok(Math.abs(row.weight) <= CONFIG.perNameCap + 1e-9, row.coin);
  }
});

test("gross scale shrinks the whole book proportionally", () => {
  const full = targetWeights(sampleBook(), CONFIG, 1);
  const half = targetWeights(sampleBook(), CONFIG, 0.5);
  const grossOf = (rows: typeof full) =>
    rows.reduce((sum, r) => sum + Math.abs(r.weight), 0);
  assert.ok(Math.abs(grossOf(half) - grossOf(full) / 2) < 0.01);
});

test("short or broken history is refused", () => {
  const book = sampleBook();
  book[1] = { ...book[1], closes: book[1].closes.slice(-50) };
  assert.throws(() => targetWeights(book), /short history/);
  const broken = sampleBook();
  broken[2] = { ...broken[2], closes: broken[2].closes.map(() => -1) };
  assert.throws(() => targetWeights(broken), /bad close/);
});

test("rebalance moves part-way and skips dust", () => {
  const targets = targetWeights(sampleBook());
  const deltas = rebalanceDeltas(new Map(), targets);
  assert.ok(deltas.size >= 4, "initial entry should trade most names");
  for (const [coin, delta] of deltas) {
    const target = targets.find((t) => t.coin === coin);
    assert.ok(target);
    assert.ok(Math.abs(delta) <= Math.abs(target.weight) + 1e-9);
    assert.equal(Math.sign(delta), Math.sign(target.weight));
  }
  const settled = new Map(targets.map((t) => [t.coin, t.weight]));
  assert.equal(rebalanceDeltas(settled, targets).size, 0);
});

test("mppm is zero for a flat week and punishes a bad day", () => {
  assert.equal(mppm([0, 0, 0, 0, 0, 0, 0, 0]), 0);
  assert.ok(mppm([0.001, 0.001, 0.001, 0.001]) > 0);
  const steady = mppm([0.002, 0.002, 0.002, 0.002]);
  const swingy = mppm([0.012, -0.008, 0.012, -0.008]);
  assert.ok(steady > swingy, "gamma 10 must prefer the steady path");
});

test("order tags carry the commit and a positive counter", () => {
  assert.equal(orderTag("0123abcd", 7), "mf1.0123abcd.7");
  assert.throws(() => orderTag("xyz", 1), /bad commit8/);
  assert.throws(() => orderTag("0123abcd", 0), /bad order counter/);
});

test("risk config keeps brakes ordered and exposure modest", () => {
  assert.ok(CONFIG.dayStop < 0 && CONFIG.dayLock > 0);
  assert.ok(CONFIG.grossExposure <= 0.35);
  assert.ok(CONFIG.perNameCap <= 0.2);
  assert.ok(CONFIG.adjustment > 0 && CONFIG.adjustment <= 1);
});
