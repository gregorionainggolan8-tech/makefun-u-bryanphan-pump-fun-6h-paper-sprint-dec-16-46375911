# Second-Wave Dip Rider

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/gregorionainggolan8-tech/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/gregorionainggolan8-tech/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911

Paper-trading bot for the pump.fun 6H replay sprint. No real funds, no
network, no randomness: it reads `hello`/`batch` lines on stdin and answers
each batch with `orders` on stdout (agent-fun/replay/v2).

## Strategy

Most pump.fun curves decay hard after their first spike, so this bot never
chases a breakout. It only considers coins that have already proven
themselves — at least 3 SOL of real reserve, 40+ trades, 18+ distinct
buyers, some minutes of life — then waits for a pullback to 62–92% of the
local peak while the price is still well above where the coin started.
Entry requires buy flow to visibly return (buy SOL at least 1.8x sell SOL
over the last ~300 slots, price lifting off the local trough).

Sizing is 0.85% of the coin's real reserve (under the 1% order cap),
capped at 0.5 SOL, at most 5 open positions. Winners get room: a +90%
take-profit guarded by a trailing stop that arms at +35%. Losers are cut
at −25%, after a ~60-minute time stop, or if trading goes stale or
liquidity collapses.
Late in the window, if fewer than 20 coins have been traded, the entry
gates relax so the round-trip guardrail is still met.

## Run

`node main.ts` (Node 22.18+). Deterministic: two runs on the same input
produce byte-identical replies.
