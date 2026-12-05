# Stage 0b spike: router ↔ percolator-lean v2 seam (X1 testnet, 2026-12-05)

Throwaway. `src/lib.rs` is the seam program (`4hNu3wjnMRp8LBLReFyEzsHq7hKNocyUE3G6RmmkRS6t`, upgrade
authority admin.json) standing in for the router; `seam-flow.ts` runs the whole flow against the lean
engine `E3ZM3K…` and our live router median. Results and decisions: docs/DECENTRALIZATION-RUNBOOK-2026-12-05.md,
"Stage 0b".

Build: `cargo build-sbf --tools-version v1.53` (copy ../../Cargo.lock in first). Run the script from
`_spike_lean_v2/` (its node_modules): `npx tsx seam-flow.ts`.
