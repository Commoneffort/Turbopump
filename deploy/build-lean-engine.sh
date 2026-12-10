#!/usr/bin/env bash
# Builds the lean engine at the commit pinned in deploy/lean-engine.pin, from a checkout of
# Yakovenko's percolator-lean (remotes: origin = our fork, upstream = his repo) in ../lean-engine,
# and checks the certified binary's SHA-256 against the pin. Our code never changes the engine:
# any difference from upstream at the pinned commit is an error.
#
#   deploy/build-lean-engine.sh            # build the pinned commit
#   deploy/build-lean-engine.sh <commit>   # build another upstream commit (to try a newer one)
set -euo pipefail
cd "$(dirname "$0")/.."
. deploy/lean-engine.pin
want=${1:-$commit}
dir=$(cd .. && pwd)/lean-engine/percolator-lean
if [ ! -d "$dir/.git" ]; then
  mkdir -p "$(dirname "$dir")"
  git clone -q "$fork" "$dir"
  git -C "$dir" remote add upstream "$upstream"
fi
git -C "$dir" fetch -q upstream
git -C "$dir" merge-base --is-ancestor "$want" upstream/HEAD || { echo "$want is not on upstream's main"; exit 1; }
[ -z "$(git -C "$dir" status --porcelain --untracked-files=no)" ] || { echo "$dir has local changes: the engine must be upstream's code"; exit 1; }
git -C "$dir" checkout -q "$want"
cd "$dir"
lake build Percolator.Core.Dispatch 2>&1 | tail -1
lake build lean-svm:lean-svm 2>&1 | tail -1
D=.lake/packages/lean-svm
mkdir -p build
LEAN_PATH="$D/.lake/build/lib/lean:.lake/build/lib/lean" "$D/.lake/build/bin/lean-svm" build Percolator.Core.Dispatch Percolator.Core.entrypoint -o build/percolator.so --certify 2>&1 | grep -E "refinement|output"
got=$(sha256sum build/percolator.so | cut -d' ' -f1)
echo "$want -> $dir/build/percolator.so $got ($(stat -c %s build/percolator.so) B)"
if [ "$want" = "$commit" ] && [ "$got" != "$sha256" ]; then echo "SHA-256 differs from the pin ($sha256)"; exit 1; fi
