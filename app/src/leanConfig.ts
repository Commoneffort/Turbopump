// The lean v2 markets of this network (app/src/<network>.lean.json, a copy of deploy/<network>.lean.json kept equal by deploy/release-check.sh; X1 testnet and Solana devnet), shared by
// the pages that show lean accounts beside v16 ones.
import { PublicKey } from "@solana/web3.js";
import * as C from "./chain";
import LEAN_X1 from "./x1-testnet.lean.json";
import LEAN_DEVNET from "./devnet.lean.json";

export type LeanConfig = { mint: string; dex: string; vaults: { symbol: string; feed: string; market: string; vault: string }[] };
const BY_NETWORK: Record<string, LeanConfig> = { "x1-testnet": LEAN_X1 as LeanConfig, devnet: LEAN_DEVNET as LeanConfig };
export const LEAN: LeanConfig | undefined = BY_NETWORK[C.NETWORK]?.vaults.length ? BY_NETWORK[C.NETWORK] : undefined;
export const LEAN_DEX: PublicKey | undefined = LEAN ? new PublicKey(LEAN.dex) : undefined;
export const isLeanDex = (k: PublicKey | string | undefined) => !!LEAN && !!k && k.toString() === LEAN.dex;

/** Lean positions and fills are shown with asset numbers LEAN_ASSET_BASE + the market's engine id,
 *  so they never collide with v16 asset indexes. */
export const LEAN_ASSET_BASE = 1000;
const symbols = new Map<number, string>();
/** Notes a lean market's engine id (read from its account) and its symbol. */
export const noteLeanMarket = (marketId: bigint | number, symbol: string) => symbols.set(LEAN_ASSET_BASE + Number(marketId), symbol);
export const isLeanAsset = (asset: number) => asset >= LEAN_ASSET_BASE;
export const leanSymbol = (asset: number) => symbols.get(asset);
