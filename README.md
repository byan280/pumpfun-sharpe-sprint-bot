# pumpfun-sharpe-sprint-bot

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/byan280/pumpfun-sharpe-sprint-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/byan280/pumpfun-sharpe-sprint-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A deterministic paper-trading bot for the pump.fun 6-hour forward replay. It trades only paper money, sizes positions by realised volatility, exits fast on take-profit, stop-loss and trailing stops, holds at most 5 positions, spreads round trips across many mints, and halts on drawdown — aiming for a steady hourly Sharpe ratio, not one lucky moonshot.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref={referral_code}&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>

## Protocol

The harness speaks NDJSON on stdin and reads NDJSON on stdout. It sends a
`hello` message (replay config: starting cash, fees, slot time), then `batch`
messages carrying trade events stamped with a `slot` number. The bot answers
every batch with one `orders` message. An `end` message or stdin EOF closes
the replay; the bot flattens every open position first. `node main.ts
events.jsonl` also accepts a file of NDJSON lines. The same input stream
always yields the same orders: no clock, no randomness, no network, no files.
