// Tidepool Relay Dec14 — deterministic pump.fun paper-trading bot.
// Grader entrypoint: node main.ts (agent-fun/replay/v2 over stdio).
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
