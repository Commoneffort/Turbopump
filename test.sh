#!/bin/sh
# Builds the on-chain programs (vault and router), then runs every test against them and the
# Percolator binary.
set -e
cd "$(dirname "$0")"
cargo build-sbf --tools-version v1.53 --sbf-out-dir target/deploy >/dev/null 2>&1 || cargo build-sbf --tools-version v1.53 --sbf-out-dir target/deploy
(cd router && cargo build-sbf --tools-version v1.53 --sbf-out-dir ../target/deploy >/dev/null 2>&1 || cargo build-sbf --tools-version v1.53 --sbf-out-dir ../target/deploy)
# (The deployed programs' keys are only needed to deploy; a clone without keys/ still tests.)
[ -f keys/percolator_vault-keypair.json ] && cp keys/percolator_vault-keypair.json target/deploy/percolator_vault-keypair.json
[ -f keys/router-keypair.json ] && cp keys/router-keypair.json target/deploy/percolator_router-keypair.json
cargo test "$@"

# The X1 build (reported prices instead of Pyth): its own binaries, its own tests.
cargo build-sbf --tools-version v1.53 --features x1 --sbf-out-dir target/deploy-x1-test >/dev/null 2>&1 || cargo build-sbf --tools-version v1.53 --features x1 --sbf-out-dir target/deploy-x1-test
(cd router && cargo build-sbf --tools-version v1.53 --features x1 --sbf-out-dir ../target/deploy-x1-test >/dev/null 2>&1 || cargo build-sbf --tools-version v1.53 --features x1 --sbf-out-dir ../target/deploy-x1-test)
cargo test --features x1 --test x1 --test swap --test reporters "$@"

# The lean v2 engine path: the certified lean binary in LiteSVM 0.18 (needs toolchain 1.97.1 and
# the lean build at ../_spike_lean_v2, or LEAN_SO). Skipped, with a note, where either is missing.
if rustup toolchain list | grep -q '^1.97.1' && [ -f "${LEAN_SO:-../_spike_lean_v2/percolator-lean/build/percolator.so}" ]; then
  # The vault tests sign as the router through a test-only stand-in (lean-tests/router-stub).
  (cd lean-tests/router-stub && cargo build-sbf --tools-version v1.53 --sbf-out-dir ../target/stub >/dev/null 2>&1)
  (cd lean-tests && cargo +1.97.1 test "$@")
else
  echo "lean-tests skipped: needs toolchain 1.97.1 and the lean binary (LEAN_SO)"
fi
