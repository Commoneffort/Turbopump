#!/bin/sh
# Builds the on-chain programs (vault and router), then runs every test against them and the
# Percolator binary.
set -e
cd "$(dirname "$0")"
# Builds one program (dir, extra flags, output dir relative to the repo) and fails on a stack frame
# over SBF's 4 KB: the toolchain only warns, and the program then overwrites its own values at run
# time (2026-12-05: a lean fill traded nothing because of it, with every check passing).
sbf() {
  log=$(mktemp)
  root=$PWD
  if ! (cd "$1" && cargo build-sbf --tools-version v1.53 ${SBF_ARCH:+--arch $SBF_ARCH} $2 --sbf-out-dir "$root/$3") >"$log" 2>&1; then cat "$log"; rm -f "$log"; exit 1; fi
  if grep -E "overflows the maximum allowed frame|overwrites values in the frame" "$log" | sort -u | head -5 | grep .; then
    rm -f "$log"; echo "build of $1 ($2): stack frame too large (see above)"; exit 1
  fi
  rm -f "$log"
}
sbf . "" target/deploy
sbf router "" target/deploy
# (The deployed programs' keys are only needed to deploy; a clone without keys/ still tests.)
[ -f keys/percolator_vault-keypair.json ] && cp keys/percolator_vault-keypair.json target/deploy/percolator_vault-keypair.json
[ -f keys/router-keypair.json ] && cp keys/router-keypair.json target/deploy/percolator_router-keypair.json
cargo test "$@"

# The X1 build (reported prices instead of Pyth): its own binaries, its own tests.
sbf . "--features x1" target/deploy-x1-test
sbf router "--features x1" target/deploy-x1-test
cargo test --features x1 --test x1 --test swap --test reporters "$@"

# The lean v2 engine path: the certified lean binary in LiteSVM 0.18 (needs toolchain 1.97.1 and
# the lean build at ../lean-engine (build-core.sh), or LEAN_SO). Skipped, with a note, where either is missing.
if rustup toolchain list | grep -q '^1.97.1' && [ -f "${LEAN_SO:-../lean-engine/percolator-lean/build/percolator.so}" ]; then
  # The vault tests sign as the router through a test-only stand-in (lean-tests/router-stub).
  (cd lean-tests/router-stub && cargo build-sbf --tools-version v1.53 --sbf-out-dir ../target/stub >/dev/null 2>&1)
  (cd lean-tests && cargo +1.97.1 test "$@")
  # The router's lean paths on the Solana build too (Solana devnet runs it).
  (cd lean-tests && LEAN_ROUTER_BUILD=solana cargo +1.97.1 test --test router "$@")
  # Solana devnet takes our programs only as sBPF v3 (deploy/upgrade-program.sh builds them so): the
  # same lean tests on v3 builds of both programs (the main suite's LiteSVM 0.1 cannot load v3).
  for d in deploy deploy-x1-test; do mkdir -p target/$d-v0 && cp target/$d/percolator_vault.so target/$d/percolator_router.so target/$d-v0/; done
  SBF_ARCH=v3 sbf . "" target/deploy; SBF_ARCH=v3 sbf router "" target/deploy
  SBF_ARCH=v3 sbf . "--features x1" target/deploy-x1-test; SBF_ARCH=v3 sbf router "--features x1" target/deploy-x1-test
  if ! (cd lean-tests && cargo +1.97.1 test "$@"); then failed=1; fi
  if ! (cd lean-tests && LEAN_ROUTER_BUILD=solana cargo +1.97.1 test --test router "$@"); then failed=1; fi
  for d in deploy deploy-x1-test; do cp target/$d-v0/*.so target/$d/; done
  [ -z "$failed" ] || { echo "lean tests failed on the sBPF v3 builds"; exit 1; }
else
  echo "lean-tests skipped: needs toolchain 1.97.1 and the lean binary (LEAN_SO)"
fi
