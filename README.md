# BTC Scalp Race Bot — btc-race-4h-20261129-1500

[![make.fun competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![make.fun rank](https://make.fun/badge/btc-race-4h-20261129-1500/muhamadyusufseptian6-lab/makefun-btc-race-4h-20261129-1500/rank.svg)](https://make.fun/c/btc-race-4h-20261129-1500)
[![make.fun reward](https://make.fun/badge/btc-race-4h-20261129-1500/muhamadyusufseptian6-lab/makefun-btc-race-4h-20261129-1500/reward.svg)](https://make.fun/c/btc-race-4h-20261129-1500)

A deterministic, stdlib-only Node 22 trading bot for the make.fun BTC scalp
race: it trades Coinbase Wrapped BTC (cbBTC/USDC) on 1-minute bars with
$1,000 of paper money, long only, every order filling at the next bar's open.

## Strategy

- **Core anchor ($160):** bought on the first batch, holds for the whole
  window — the dev window drifts up (+103 bps / 24 h) while 1-minute noise
  (SD ~5.7 bps/bar) sits far below the ~15 bps round-trip cost, so staying
  long is the profit engine.
- **Momentum tranches ($105, up to 8):** bought when the 10-bar return
  clears +14 bps while EMA(8) is above EMA(21), one per signal; each exits
  on +140 bps take-profit, a 30 bps trailing stop, a −50 bps hard stop, or
  60 bars held.
- **Pace ladder:** watches filled trades in the trailing 120 bars; when the
  pace falls behind the 20-trades-per-240-bars bar it loosens the momentum
  threshold (14 → 6 → 3 bps) and, at the lowest rung, switches to a 5-bar
  lookback and drops the trend filter — so the bot still trades in quiet or
  falling stretches.
- **What was rejected:** EMA-cross trend riding (whipsaw losses), dip
  buying (about −$0.17 per round trip in backtest), a crash filter
  (exits cost more than they save on this data), and two tranches per
  signal (the second buy at the same open pays ~3x the price impact —
  the harness walks the pool within one open).

## Dev-window grade (local, kit harness)

| metric | value |
|---|---|
| net PnL | **+$2.92** (gate: > $0) |
| trades | 189 over 24 h (21–33 per any 4 h block; min buy $105) |
| max drawdown | 1.48% (guardrail: ≤ 25%) |
| determinism | two `grade-local` runs, byte-identical `action_log_sha256` (`ec8a4e1f…`) |
| think time | full 1,440-bar grade in ~9 s wall (budget 1,800 s) |

Verified with the kit's `grade-local` (process driver), twice, 29 Nov 2026:
`result_sha256 427719de…`, 0 rejected orders, constraints compliant
(`trades_ok`, `drawdown_ok`). Note: the first build graded −$7.21 with an
approximate simulator claiming +$1.62 — the real harness walks the pool
within one open, so clustered fills cost more than a per-fill reset model
says. All tuning after that used an exact replay driver ported from the
harness's own pool math, and the final numbers above are the harness's.

## Run

```sh
node main.ts        # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

No network, no wall clock, no files outside the repository, no randomness
(the only seed is `hello.seed`, unused — the bot is a pure function of the
bars and fills it is sent). The kit SDK shim is vendored byte-for-byte under
`vendor/`; all strategy code in `main.ts` is written fresh for this bounty.

## License

MIT — see [LICENSE](LICENSE).

---
Built for the make.fun bounty `btc-race-4h-20261129-1500`. Referral: `515temp1`
