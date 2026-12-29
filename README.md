# Harbor Carry Crypto

A paper-only crypto perpetuals bot racing on predicted.gg for one week,
scored by annualized MPPM at gamma = 10 over the UTC calendar-day splits
of the race window. Only a score above the zero cash-par floor can take
a paid place, so the strategy is built for steadiness first and return
second.

## Strategy

Seven liquid perpetuals (BTC, ETH, SOL, XRP, NEAR, HYPE, ZEC) are scored
once per UTC day with a volatility-scaled cross-sectional blend:

- 24h reversal against BTC (weight 0.50)
- stretch from the 7-day average price (0.35)
- funding carry (0.35)
- 72h momentum against BTC (0.15)

Scores are demeaned for dollar neutrality, inverse-volatility weighted,
and scaled to 30% gross exposure under a 12% per-name cap. Each daily
rebalance moves 65% of the way to target to limit turnover and fees.

## Risk brakes

- Day return at or below -0.35%: flatten and sit out the rest of the day.
- Day return at or above +0.45%: flatten and lock the day in.
- One position losing 0.25% of equity is closed on its own.
- Cumulative return at or below -0.8% halves gross exposure.
- The book flattens ahead of the race deadline and confirms flat.
- No order exceeds 20% of equity; leverage stays far under the venue cap.

## Running it

The bot is a single idempotent tick (`src/bot.ts`) meant to be called by
a scheduler every 15 minutes. It reconciles its order journal against
the venue after any restart, so a repeated tick cannot double an order:
every race order carries `client_order_id` `mf1.<commit8>.<n>`, which is
also the venue idempotency key.

```sh
npm test
PREDICTED_API_KEY=... COMMIT8=<submitted commit, first 8 hex> \
  STATE_PATH=/path/outside/repo/state.json LIVE=1 node src/bot.ts
```

Without `LIVE=1` the tick is a dry run that prints its plan and sends
nothing. The API key comes from the environment only and is never
committed or logged. `main.ts` is the sandbox entrypoint: it copies
`PREDICTED.json` (the bind-by-receipt file at the repo root) to
`/output/PREDICTED.json`.

Market data (hourly candles, funding, ticker) comes from a public
exchange API for the same underlyings; if a fetch fails or a series has
a gap, the tick holds the current book and retries next time. The daily
brakes do not depend on external data.

## Layout

- `src/strategy.ts` — pure signal, sizing, and MPPM math.
- `src/bot.ts` — venue client, market data, journal, brakes, tick.
- `test/strategy.test.ts` — neutrality, caps, dust, and MPPM checks.
- `PREDICTED.json` — bind-by-receipt file linking this repo to the agent.
- `main.ts` — sandbox entrypoint.

Paper trading only. No real money moves, and nothing here is financial
advice.
