#!/bin/sh
# Stage 3 soak (lean v2, X1 testnet): every SOAK_EVERY seconds (default an hour) runs the live
# drills — a market trade on ETH through the keeper, a track record round trip, standing orders +
# shield, and a buy and sell on maker quotes — and writes one line per drill to
# deploy/logs/lean-soak.log: "<UTC time> <drill> PASS|FAIL <last line>". The watchdog alerts on a
# FAIL (scripts/watchdog.ts `lean`). Each round costs a few hundredths of an XNT in fees.
#
#   setsid deploy/lean-soak.sh >> deploy/logs/lean-soak.out 2>&1 < /dev/null &
cd "$(dirname "$0")/../app" || exit 1
LOG=${SOAK_LOG:-../deploy/logs/lean-soak.log}
[ -z "$SOAK_ROUNDS" ] && echo $$ > ../deploy/logs/lean-soak.pid; round=0
RPC=${SOAK_RPC:-https://rpc.testnet.x1.xyz}
run() { # name, then the command; each drill starts from a clean account (lean-drill-reset.ts)
  name=$1; shift
  reset=$(NETWORK=x1-testnet RPC=$RPC timeout 400 npx tsx scripts/lean-drill-reset.ts 2>&1 | grep -E "RESET (PASSED|FAILED)" | tail -1 | cut -c1-200)
  case "$reset" in *PASSED*) ;; *) echo "$(date -u +%FT%TZ) reset FAIL ${reset:-no result}" >> "$LOG" ;; esac
  out=$(NETWORK=x1-testnet RPC=$RPC timeout 600 "$@" 2>&1 | grep -v "punycode\|trace-dep" | grep -E "PASSED|FAILED" | tail -1 | cut -c1-200)
  case "$out" in *PASSED*) r=PASS ;; *) r=FAIL ;; esac
  echo "$(date -u +%FT%TZ) $name $r ${out:-no result}" >> "$LOG"
}
while :; do
  run market env SYMBOL=ETH SIZE=0.02 USDC=50 npx tsx scripts/lean-drill.ts
  run record npx tsx scripts/lean-drill-record.ts
  run orders npx tsx scripts/lean-drill-orders.ts
  run quotes env MAKER_PRICES=${MAKER_PRICES:-http://127.0.0.1:8091} npx tsx scripts/lean-maker.ts drill BTC
  round=$((round + 1)); [ -n "$SOAK_ROUNDS" ] && [ "$round" -ge "$SOAK_ROUNDS" ] && exit 0
  sleep "${SOAK_EVERY:-3600}"
done
