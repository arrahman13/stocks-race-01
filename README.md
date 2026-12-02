# Slow Regime Rider

[![stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/arrahman13/stocks-race-01/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/arrahman13/stocks-race-01/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the [stocks-race-24h-20261202-0400 bounty on make.fun](https://make.fun/bounty/stocks-race-24h-20261202-0400).

Slow Regime Rider trades four xStocks (NVDAx, QQQx, SPYx, TSLAx) on 1-minute
bars: it holds the top-2 assets by trailing 300-bar return at 50% of equity
each, rebalanced every 45 bars, only while the equal-weight 300-bar market
return is above +0.10%, and flattens to cash when it falls below -0.10%. A
10%-of-equity sleeve buys 60-bar-high breakouts on NVDAx/TSLAx and exits at
a +1.0% take-profit or a 0.6% trailing stop, with an 8% equity-drawdown brake
that latches flat. Fully deterministic.

Verified on the frozen 24h dev window with the kit's own grader: net PnL
+$10.20, 23 trades, max drawdown 1.29%, 0 rejected orders.
