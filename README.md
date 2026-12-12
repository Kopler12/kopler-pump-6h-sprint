# kopler-pump-6h-sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Kopler12/kopler-pump-6h-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Kopler12/kopler-pump-6h-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Autonomous paper-trading bot for the Pump.fun 6h Paper Sprint
(`pumpfun-replay/v2`, Node 22, `main.ts`, zero dependencies beyond the
vendored protocol shim in `vendor/makefun-bot.ts`).

## Strategy

Iterating against the dev window showed that chasing fresh-coin momentum
loses: with a 2-slot fill latency you buy the top of the launch frenzy and
sell into the dump, and quiet coins just bleed curve fees. The repeatable
pattern was the opposite trade — capitulation dips on established curves:

- **Dip entries (main trade).** A coin that has been alive for at least
  5,000 slots, holds 8–70 SOL of real reserves, still trades actively, and
  has dropped at least 15% over the last ~150 slots (but not crashed below
  15% of its all-time peak, which marks a rug rather than a dip) tends to
  bounce partway back. The bot buys the dip in slices — the per-reply cap
  is 1% of real reserves, so a ~1.3 SOL position is built over several
  batches while the dip lasts — takes profit at +20%, cuts at −8%, and
  recycles the slot after 8,000 slots regardless. A 6% slippage cap
  on buys avoids filling after the bounce has already happened.
- **Filler tickets (breadth).** Dip setups are rare and the guardrails want
  round trips on at least 20 coins, so whenever at least two of the five
  position slots would stay free, the bot takes a tiny 0.02 SOL early ticket
  on a young coin whose creator has not loaded up. These exit at +30% /
  −15% or after 600 slots, and are sized so their expected bleed is
  negligible next to a single dip trade.

The bot is a pure function of the batch stream — no wall clock, no
unseeded randomness — so the two grading executions produce byte-identical
action logs.
