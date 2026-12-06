#!/bin/bash
# Starts, stops or shows the Solana devnet services (executor, keeper, and the watchdog that
# sends alerts: scripts/watchdog.ts). Each one's process
# group id is kept in deploy/logs/, so stopping never has to search the process list by name.
#   deploy/devnet-services.sh start | stop | status | restart-executor
# A service that exits (a crash, or the executor's own watchdog) is started again after 5 s;
# `stop` ends the restart loop with it.
cd "$(dirname "$0")/.."
RPC=${DEVNET_RPC:-$(cat ~/.config/percolator/devnet-rpc 2>/dev/null || echo https://api.devnet.solana.com)}
mkdir -p deploy/logs
running() { [ -f "deploy/logs/$1.pid" ] && kill -0 -- "-$(cat "deploy/logs/$1.pid")" 2>/dev/null; }
stop() { if running $1; then kill -- "-$(cat deploy/logs/$1.pid)"; echo "$1 stopped"; fi; rm -f deploy/logs/$1.pid; }
case "$1" in
  start)
    # The v16 market's executor and fills log are paused on devnet since 2026-12-06 (DEVNET_V16=1
    # starts them): its keeper is off (see below), its fills failed, and their requests used up
    # this server's share of the public devnet RPC, which the lean keeper needs.
    if [ -n "$DEVNET_V16" ] && ! running devnet-executor; then
      (cd app && RPC=$RPC setsid sh -c 'echo $$ > ../deploy/logs/devnet-executor.pid; while :; do npx tsx scripts/executor.ts; echo "$(date -u +%T) restart: devnet-executor exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/executor.log 2>&1 < /dev/null &)
    fi
    # A backup executor with a wallet of its own (see deploy/x1-services.sh): it starts once
    # ~/.config/solana/percolator-test/backup-executor.json exists. Kept off for now (the wallet is
    # funded, as backup-executor.json.standby): on the public devnet RPC two executors throttle
    # each other, and the primary itself leaves fills minutes late. Rename it back once devnet has
    # an RPC that keeps up.
    BACKUP_KEY=$HOME/.config/solana/percolator-test/backup-executor.json
    if [ -f "$BACKUP_KEY" ] && ! running devnet-backup-executor; then
      (cd app && RPC=$RPC KEYPAIR=$BACKUP_KEY BACKUP_AFTER_SECS=180 setsid sh -c 'echo $$ > ../deploy/logs/devnet-backup-executor.pid; while :; do npx tsx scripts/executor.ts; echo "$(date -u +%T) restart: devnet-backup-executor exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/devnet-backup-executor.log 2>&1 < /dev/null &)
    fi
    if ! running devnet-watchdog; then
      (cd app && NETWORK=devnet RPC=$RPC setsid sh -c 'echo $$ > ../deploy/logs/devnet-watchdog.pid; while :; do npx tsx scripts/watchdog.ts; echo "$(date -u +%T) restart: devnet-watchdog exited with status $?, starting it again in 30 s"; sleep 30; done' >> ../deploy/logs/devnet-watchdog.log 2>&1 < /dev/null &)
    fi
    # Every fill of every account, kept for the weekly payouts (scripts/fills-log.ts).
    if [ -n "$DEVNET_V16" ] && ! running devnet-fills-log; then
      (cd app && NETWORK=devnet RPC=$RPC setsid sh -c 'echo $$ > ../deploy/logs/devnet-fills-log.pid; while :; do npx tsx scripts/fills-log.ts; echo "$(date -u +%T) restart: devnet-fills-log exited with status $?, starting it again in 30 s"; sleep 30; done' >> ../deploy/logs/devnet-fills-log.log 2>&1 < /dev/null &)
    fi
    # (Off since 2026-12-06: deploy/devnet-tool, built 2026-10-20, can no longer decode the devnet
    # market and crash-looped from ~2026-12-03, using up the public RPC's limits. DEVNET_V16_KEEPER=1
    # starts it once it is rebuilt.)
    if [ -n "$DEVNET_V16_KEEPER" ] && ! running devnet-keeper; then
      (DEVNET_RPC=$RPC setsid sh -c 'echo $$ > deploy/logs/devnet-keeper.pid; while :; do deploy/devnet-tool keeper; echo "$(date -u +%T) restart: devnet-keeper exited with status $?, starting it again in 5 s"; sleep 5; done' >> deploy/logs/keeper.log 2>&1 < /dev/null &)
    fi
    # The lean v2 keeper (scripts/lean-keeper.ts): on Solana reporters post only when Pyth fails, so it
    # posts the seat-1 team key's price itself with each median it takes (LEAN_POST_KEY); slower polls
    # for the public devnet RPC's limits.
    if [ -f deploy/devnet.lean.json ] && ! running devnet-lean-keeper; then
      (cd app && NETWORK=devnet RPC=$RPC KEYPAIR=$HOME/.config/solana/percolator-test/deployer.json LEAN_POST_KEY=../keys/witness-keypair.json \
        POLL_MS=${LEAN_POLL_MS:-3000} LIQ_SCAN_MS=60000 ORDER_SCAN_MS=20000 \
        setsid sh -c 'echo $$ > ../deploy/logs/devnet-lean-keeper.pid; while :; do npx tsx scripts/lean-keeper.ts; echo "$(date -u +%T) restart: devnet-lean-keeper exited with status $?, starting it again in 5 s"; sleep 5; done' >> ../deploy/logs/devnet-lean-keeper.log 2>&1 < /dev/null &)
    fi
    sleep 2
    "$0" status
    ;;
  stop) stop devnet-executor; stop devnet-backup-executor; stop devnet-keeper; stop devnet-watchdog; stop devnet-fills-log; stop devnet-lean-keeper ;;
  restart-executor) stop devnet-executor; sleep 1; "$0" start ;;
  status)
    for s in devnet-executor devnet-backup-executor devnet-keeper devnet-watchdog devnet-fills-log devnet-lean-keeper; do
      if running $s; then echo "$s running (process group $(cat deploy/logs/$s.pid))"; else echo "$s not running"; fi
    done
    ;;
  *) echo "usage: $0 start | stop | status | restart-executor"; exit 1 ;;
esac
