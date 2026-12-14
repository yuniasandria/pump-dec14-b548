# pump-dec14-b548

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/yuniasandria/pump-dec14-b548/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/yuniasandria/pump-dec14-b548/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Tidepool Relay Dec14: a deterministic paper-trading bot for the pump.fun
6-hour replay. It buys proven, deep-reserve survivor curves on pullbacks and
fresh whale prints, pyramids only while demand proof renews, harvests winners
in stages behind a trailing exit, cuts losers on a hard stop or flow flip,
and shrinks size as equity drawdown grows. A late-window filler guarantees
the 20-coin round-trip guardrail.

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

## Run it

```sh
node main.ts
```

The grader speaks agent-fun/replay/v2 over stdio; `strategy.ts` holds the
strategy, `vendor/makefun-bot.ts` is the kit SDK shim, and `tools/sim.ts`
replays a kit dev dataset locally:

```sh
node tools/sim.ts <kit>/dataset 0 24
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
