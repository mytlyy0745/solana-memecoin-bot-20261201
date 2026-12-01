// Entrypoint: run the breadth-first strategy under the replay harness.
// The harness starts this file as `node /bot/main.ts` (Node 22 strips the
// types; no build, no install). It sends a hello line, then one batch per
// slot, and this bot answers each batch with its orders.
import { runBot } from "./vendor/makefun-bot.ts";
import { DEFAULT_PARAMS, createStrategyBot } from "./strategy.ts";

await runBot(createStrategyBot(DEFAULT_PARAMS));
