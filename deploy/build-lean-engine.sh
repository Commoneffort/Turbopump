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
# (The full name: a short one can be made to match another commit.)
[ ${#want} -eq 40 ] || { echo "name the commit in full (40 characters): $want"; exit 1; }
dir=$(cd .. && pwd)/lean-engine/percolator-lean
if [ ! -d "$dir/.git" ]; then
  mkdir -p "$(dirname "$dir")"
  git clone -q "$fork" "$dir"
  git -C "$dir" remote add upstream "$upstream"
fi
git -C "$dir" fetch -q upstream
git -C "$dir" merge-base --is-ancestor "$want" upstream/HEAD || { echo "$want is not on upstream's main"; exit 1; }
[ -z "$(git -C "$dir" status --porcelain)" ] || { echo "$dir has local changes: the engine must be upstream's code"; exit 1; }
git -C "$dir" checkout -q "$want"
cd "$dir"
# The compiler too is upstream's, as the engine's own manifest pins it.
S=.lake/packages/lean-svm
want_svm=$(sed -n '/lean-svm.git/,/"rev"/s/.*"rev": "\([0-9a-f]*\)".*/\1/p' lake-manifest.json | head -1)
if [ -d "$S/.git" ] && [ "$(git -C "$S" rev-parse HEAD)" != "$want_svm" ]; then
  git -C "$S" cat-file -e "$want_svm" 2>/dev/null || git -C "$S" fetch -q origin
  git -C "$S" checkout -q "$want_svm"
fi
if [ -d "$S/.git" ]; then
  [ -z "$(git -C "$S" status --porcelain)" ] || { echo "$dir/$S has local changes"; exit 1; }
  grep -q "\"rev\": \"$(git -C "$S" rev-parse HEAD)\"" lake-manifest.json || { echo "$dir/$S is not at the commit lake-manifest.json pins"; exit 1; }
fi
lake build Percolator.Core.Program 2>&1 | tail -1
lake build lean-svm:lean-svm 2>&1 | tail -1
D=.lake/packages/lean-svm
mkdir -p build
LEAN_PATH="$D/.lake/build/lib/lean:.lake/build/lib/lean" "$D/.lake/build/bin/lean-svm" build Percolator.Core.Program Percolator.Core.program -o build/percolator.so --certify 2>&1 | grep -E "refinement|output"
got=$(sha256sum build/percolator.so | cut -d' ' -f1)
echo "$want -> $dir/build/percolator.so $got ($(stat -c %s build/percolator.so) B)"
if [ "$want" = "$commit" ] && [ "$got" != "$sha256" ]; then echo "SHA-256 differs from the pin ($sha256)"; exit 1; fi
