#!/bin/bash
# Starts, stops or shows the X1 testnet services: our backup price service (127.0.0.1:8091, the
# executor's second source after jack0.x1.xyz), a second one on other exchanges for the witness
# (127.0.0.1:8092), the price witness, the fill log for payouts, the watchdog (alerts, scripts/watchdog.ts), the
# executor and the keeper. Each one's process
# group id is kept in deploy/logs/, so stopping never has to search the process list by name.
#   deploy/x1-services.sh start | stop | status
# A service that exits (a crash, or the executor's own watchdog) is started again after 5 s;
# `stop` ends the restart loop with it. The logs are appended to, so a restart keeps what
# happened before it.
# The v16 markets were retired on 2026-12-28 (everyone trades on lean): their executors, makers and
# keeper start only with X1_V16=1. After a pause they first pay to catch up every slot missed
# (~400 XNT for 17 days).
cd "$(dirname "$0")/.."
# Every service sends through the local relay (app/scripts/rpc-relay.ts): one HTTP/2 connection to
# the public RPC, paced under its per-IP caps (requests, transactions and connections a 5 s).
UPSTREAM=${X1_RPC:-https://rpc.testnet.x1.xyz}
RELAY_PORT=18899
RPC=${X1_SERVICES_RPC:-http://127.0.0.1:$RELAY_PORT}
KEY=${PERCOLATOR_KEYPAIR:-$HOME/.config/solana/percolator-x1/deployer.json}
mkdir -p deploy/logs
# The witness runs on another machine once this file exists (docs: "Run the Turbopump price witness
# on another machine"); then this server starts neither the witness nor its price source.
[ -f "$HOME/.config/percolator/witness-elsewhere" ] && NO_WITNESS=1
running() { [ -f "deploy/logs/$1.pid" ] && kill -0 -- "-$(cat "deploy/logs/$1.pid")" 2>/dev/null; }
case "$1" in
  start)
    if ! running x1-rpc-relay; then
      (cd app && RPC_UPSTREAM=$UPSTREAM PORT=$RELAY_PORT setsid sh -c 'echo $$ > ../deploy/logs/x1-rpc-relay.pid; while :; do npx tsx scripts/rpc-relay.ts; echo "$(date -u +%T) restart: x1-rpc-relay exited with status $?, starting it again in 2 s"; sleep 2; done' >> ../deploy/logs/x1-rpc-relay.log 2>&1 < /dev/null &)
      sleep 4
    fi
    if ! running price-service; then
      (cd app && PORT=8091 EXCHANGES=coinbase,kraken,okx,bybit,kucoin SYMBOLS=${PRICE_SYMBOLS:-BTC,ETH,SOL} setsid sh -c 'echo $$ > ../deploy/logs/price-service.pid; while :; do npx tsx scripts/price-service.ts; echo "$(date -u +%T) restart: price-service exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/price-service.log 2>&1 < /dev/null &)
    fi
    # The witness's own price source (127.0.0.1:8092): exchanges the one above does not read, so the
    # reporter and the witness never read the same prices, even while jack0.x1.xyz is down.
    if [ -z "$NO_WITNESS" ] && ! running price-witness-source; then
      (cd app && PORT=8092 EXCHANGES=bitstamp,gemini,bitfinex,mexc SYMBOLS=${PRICE_SYMBOLS:-BTC,ETH,SOL} setsid sh -c 'echo $$ > ../deploy/logs/price-witness-source.pid; while :; do npx tsx scripts/price-service.ts; echo "$(date -u +%T) restart: price-witness-source exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/price-witness-source.log 2>&1 < /dev/null &)
    fi
    # Three more price sources for reporter seats 2-4 (the 2026-12-05 five-reporter test): each a
    # different mix of exchanges (only nine are supported, so they overlap with 8091/8092).
    if [ -z "$NO_WITNESS" ]; then
      for P in "8093 coinbase,bitstamp,okx" "8094 kraken,gemini,bybit" "8095 kucoin,bitfinex,mexc"; do
        SP=${P%% *}; SX=${P#* }
        if ! running price-src-$SP; then
          (cd app && PORT=$SP EXCHANGES=$SX SYMBOLS=${PRICE_SYMBOLS:-BTC,ETH,SOL} setsid sh -c "echo \$\$ > ../deploy/logs/price-src-$SP.pid; while :; do npx tsx scripts/price-service.ts; echo \"\$(date -u +%T) restart: price-src-$SP exited, starting it again in 5 s\"; sleep 5; done" >> ../deploy/logs/price-src-$SP.log 2>&1 < /dev/null &)
        fi
      done
    fi
    # Price reporters for seats 0-4 (scripts/reporter-node.ts), each key with its own price source,
    # in one process: from one server the public RPC's send limit cannot carry one process per key
    # posting every slot. (Seat 0 was the v16
    # executor's; it has posted from here since 2026-12-29.) Outside operators run their own node elsewhere.
    if [ -z "$NO_WITNESS" ] && ! running x1-witness; then
      (cd app && NETWORK=x1-testnet RPC=$RPC REPORTER_SYMBOLS=${PRICE_SYMBOLS:-BTC,ETH,SOL} REPORTER_EVERY_MS=${REPORTER_EVERY_MS:-800} REPORTER_UNITS_PER_POST=${REPORTER_UNITS_PER_POST:-10500} \
        REPORTER_KEYS=../keys/witness-keypair.json,../keys/reporter-seat2.json,../keys/reporter-seat3.json,../keys/reporter-seat4.json,../keys/reporter-keypair.json \
        REPORTER_PRICES=http://127.0.0.1:8092,http://127.0.0.1:8093,http://127.0.0.1:8094,http://127.0.0.1:8095,http://127.0.0.1:8091 \
        setsid sh -c 'echo $$ > ../deploy/logs/x1-witness.pid; while :; do npx tsx scripts/reporter-node.ts; echo "$(date -u +%T) restart: x1-witness exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/x1-witness.log 2>&1 < /dev/null &)
    fi
    # Telegram alerts for traders (scripts/alerts-bot.ts: /watch <wallet>; reads only, no keys).
    if ! running x1-alerts; then
      (cd app && NETWORK=x1-testnet RPC=$RPC setsid sh -c 'echo $$ > ../deploy/logs/x1-alerts.pid; while :; do npx tsx scripts/alerts-bot.ts; echo "$(date -u +%T) restart: x1-alerts exited with status $?, starting it again in 30 s"; sleep 30; done' >> ../deploy/logs/x1-alerts.log 2>&1 < /dev/null &)
    fi
    if ! running x1-watchdog; then
      (cd app && NETWORK=x1-testnet RPC=$RPC KEYPAIR=$KEY setsid sh -c 'echo $$ > ../deploy/logs/x1-watchdog.pid; while :; do npx tsx scripts/watchdog.ts; echo "$(date -u +%T) restart: x1-watchdog exited with status $?, starting it again in 30 s"; sleep 30; done' >> ../deploy/logs/x1-watchdog.log 2>&1 < /dev/null &)
    fi
    # Every fill of every account, kept for the weekly payouts (scripts/fills-log.ts).
    if ! running x1-fills-log; then
      (cd app && NETWORK=x1-testnet RPC=$RPC setsid sh -c 'echo $$ > ../deploy/logs/x1-fills-log.pid; while :; do npx tsx scripts/fills-log.ts; echo "$(date -u +%T) restart: x1-fills-log exited with status $?, starting it again in 30 s"; sleep 30; done' >> ../deploy/logs/x1-fills-log.log 2>&1 < /dev/null &)
    fi
    if [ -n "$X1_V16" ] && ! running x1-executor; then
      (cd app && NETWORK=x1-testnet RPC=$RPC KEYPAIR=$KEY setsid sh -c 'echo $$ > ../deploy/logs/x1-executor.pid; while :; do npx tsx scripts/executor.ts; echo "$(date -u +%T) restart: x1-executor exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/x1-executor.log 2>&1 < /dev/null &)
    fi
    # A backup executor with a wallet of its own (scripts/executor.ts, BACKUP_AFTER_SECS): it only
    # reads until a fill or a price is 45 s overdue (the slowest normal fills land ~20 s after their target), then does the work itself. It starts once its
    # wallet file exists (fund it like the main one): ~/.config/solana/percolator-x1/backup-executor.json
    BACKUP_KEY=$HOME/.config/solana/percolator-x1/backup-executor.json
    if [ -n "$X1_V16" ] && [ -f "$BACKUP_KEY" ] && ! running x1-backup-executor; then
      (cd app && NETWORK=x1-testnet RPC=$RPC KEYPAIR=$BACKUP_KEY BACKUP_AFTER_SECS=45 setsid sh -c 'echo $$ > ../deploy/logs/x1-backup-executor.pid; while :; do npx tsx scripts/executor.ts; echo "$(date -u +%T) restart: x1-backup-executor exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/x1-backup-executor.log 2>&1 < /dev/null &)
    fi
    # Our maker (scripts/maker.ts serve): renews its matcher config before it expires (~a day) and
    # answers quotes on :18300. Starts once the maker exists (maker.ts setup <usdc>).
    MAKER_KEY=$HOME/.config/solana/percolator-x1/maker.json
    if [ -n "$X1_V16" ] && [ -f "$MAKER_KEY" ] && ! running x1-maker; then
      (cd app && NETWORK=x1-testnet RPC=$RPC MAKER_KEY=$MAKER_KEY PERCOLATOR_KEYPAIR=$KEY setsid sh -c 'echo $$ > ../deploy/logs/x1-maker.pid; while :; do npx tsx scripts/maker.ts serve 18300; echo "$(date -u +%T) restart: x1-maker exited with status $?, starting it again in 30 s"; sleep 30; done' >> ../deploy/logs/x1-maker.log 2>&1 < /dev/null &)
    fi
    # Per-asset makers on the original market (maker-<SYM>.json; MAKER_ASSETS_X1 for /api/quote):
    # their matcher configs renewed the same way, quotes on :1831x.
    for SYM in SOL BTC ETH; do
      AK=$HOME/.config/solana/percolator-x1/maker-$SYM.json
      if [ -n "$X1_V16" ] && [ -f "$AK" ] && ! running x1-maker-$SYM; then
        P=$((18310 + $(echo "SOL BTC ETH" | tr ' ' '\n' | grep -n "^$SYM$" | cut -d: -f1)))
        (cd app && NETWORK=x1-testnet RPC=$RPC MAKER_KEY=$AK PERCOLATOR_KEYPAIR=$KEY S=$SYM P=$P setsid sh -c 'echo $$ > ../deploy/logs/x1-maker-$S.pid; while :; do npx tsx scripts/maker.ts serve $P; echo "$(date -u +%T) restart: x1-maker-$S exited with status $?, starting it again in 30 s"; sleep 30; done' >> ../deploy/logs/x1-maker-$SYM.log 2>&1 < /dev/null &)
      fi
    done
    # The markets added by the split (deploy/x1-testnet.m<N>.json): each one its own executor
    # (checking every 1 s, not 0.15: the public RPC limits this server), keeper and maker
    # renewal. The original market's services are the ones above.
    # (Off since 2026-11-07: X1 runs on the original market only, the four of the split cost
    # ~10 XNT an hour to keep current. X1_EXTRA_MARKETS=1 starts them again.)
    for MF in $([ -n "$X1_V16" ] && [ -n "$X1_EXTRA_MARKETS" ] && echo deploy/x1-testnet.m[0-9].json); do
      [ -f "$MF" ] && grep -q '"market"' "$MF" || continue
      N=$(basename "$MF" .json | sed 's/.*\.m//'); MJ=$(cat "$MF")
      if ! running x1-executor-m$N; then
        (cd app && MANIFEST_JSON="$MJ" NETWORK=x1-testnet RPC=$RPC KEYPAIR=$KEY POLL_MS=${MARKET_POLL_MS:-1000} N=$N setsid sh -c 'echo $$ > ../deploy/logs/x1-executor-m$N.pid; while :; do npx tsx scripts/executor.ts; echo "$(date -u +%T) restart: x1-executor-m$N exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/x1-executor-m$N.log 2>&1 < /dev/null &)
      fi
      if ! running x1-keeper-m$N; then
        (PERCOLATOR_FIT_COMPUTE=1 PERCOLATOR_MANIFEST=$MF PERCOLATOR_NETWORK=x1-testnet DEVNET_RPC=$RPC PERCOLATOR_KEYPAIR=$KEY PERCOLATOR_FAUCET_KEY=keys/x1-faucet.json N=$N \
          setsid sh -c 'echo $$ > deploy/logs/x1-keeper-m$N.pid; while :; do deploy/x1-tool keeper; echo "$(date -u +%T) restart: x1-keeper-m$N exited with status $?, starting it again in 5 s"; sleep 5; done' >> deploy/logs/x1-keeper-m$N.log 2>&1 < /dev/null &)
      fi
      if [ -f "$MAKER_KEY" ] && ! running x1-maker-m$N; then
        (cd app && MANIFEST_JSON="$MJ" NETWORK=x1-testnet RPC=$RPC MAKER_KEY=$MAKER_KEY PERCOLATOR_KEYPAIR=$KEY N=$N setsid sh -c 'echo $$ > ../deploy/logs/x1-maker-m$N.pid; while :; do npx tsx scripts/maker.ts serve $((18300 + N)); echo "$(date -u +%T) restart: x1-maker-m$N exited with status $?, starting it again in 30 s"; sleep 30; done' >> ../deploy/logs/x1-maker-m$N.log 2>&1 < /dev/null &)
      fi
    done
    if [ -n "$X1_V16" ] && ! running x1-keeper; then
      (PERCOLATOR_FIT_COMPUTE=1 PERCOLATOR_MANIFEST=deploy/x1-testnet.json PERCOLATOR_NETWORK=x1-testnet DEVNET_RPC=$RPC PERCOLATOR_KEYPAIR=$KEY PERCOLATOR_FAUCET_KEY=keys/x1-faucet.json \
        setsid sh -c 'echo $$ > deploy/logs/x1-keeper.pid; while :; do deploy/x1-tool keeper; echo "$(date -u +%T) restart: x1-keeper exited with status $?, starting it again in 5 s"; sleep 5; done' >> deploy/logs/x1-keeper.log 2>&1 < /dev/null &)
    fi
    # The lean v2 vaults' keeper and executor (scripts/lean-keeper.ts, deploy/x1-testnet.lean.json):
    # advance, fill, settle, expire, epoch rolls, heartbeat, top-up, harvest, liquidations.
    if [ -f deploy/x1-testnet.lean.json ] && ! running x1-lean-keeper; then
      (cd app && NETWORK=x1-testnet RPC=$RPC KEYPAIR=$KEY setsid sh -c 'echo $$ > ../deploy/logs/x1-lean-keeper.pid; while :; do npx tsx scripts/lean-keeper.ts; echo "$(date -u +%T) restart: x1-lean-keeper exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/x1-lean-keeper.log 2>&1 < /dev/null &)
    fi
    # Trading bots on the lean markets (scripts/lean-bots.ts): four test wallets trade BTC, ETH and
    # SOL every few minutes (maker quotes and the queue), so the lean desk shows real trades.
    if [ -f deploy/x1-testnet.lean.json ] && ! running x1-lean-bots; then
      (cd app && NETWORK=x1-testnet RPC=$RPC KEYPAIR=$KEY setsid sh -c 'echo $$ > ../deploy/logs/x1-lean-bots.pid; while :; do npx tsx scripts/lean-bots.ts; echo "$(date -u +%T) restart: x1-lean-bots exited with status $?, starting them again in 30 s"; sleep 30; done' >> ../deploy/logs/x1-lean-bots.log 2>&1 < /dev/null &)
    fi
    sleep 2
    "$0" status
    ;;
  stop)
    for s in x1-rpc-relay price-service price-witness-source price-src-8093 price-src-8094 price-src-8095 x1-witness x1-alerts x1-watchdog x1-fills-log x1-executor x1-backup-executor x1-maker x1-maker-SOL x1-maker-BTC x1-maker-ETH x1-keeper x1-lean-keeper x1-lean-bots $(for MF in deploy/x1-testnet.m[0-9].json; do [ -f "$MF" ] && N=$(basename "$MF" .json | sed "s/.*\.m//") && echo x1-executor-m$N x1-keeper-m$N x1-maker-m$N; done); do
      if running $s; then kill -- "-$(cat deploy/logs/$s.pid)"; echo "$s stopped"; fi
      rm -f deploy/logs/$s.pid
    done
    ;;
  status)
    for s in x1-rpc-relay price-service price-witness-source price-src-8093 price-src-8094 price-src-8095 x1-witness x1-alerts x1-watchdog x1-fills-log x1-executor x1-backup-executor x1-maker x1-maker-SOL x1-maker-BTC x1-maker-ETH x1-keeper x1-lean-keeper x1-lean-bots $(for MF in deploy/x1-testnet.m[0-9].json; do [ -f "$MF" ] && N=$(basename "$MF" .json | sed "s/.*\.m//") && echo x1-executor-m$N x1-keeper-m$N x1-maker-m$N; done); do
      if running $s; then echo "$s running (process group $(cat deploy/logs/$s.pid))"; else echo "$s not running"; fi
    done
    ;;
  *) echo "usage: $0 start | stop | status"; exit 1 ;;
esac
