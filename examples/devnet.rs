//! Devnet tooling: stands up a Percolator market with a vault that runs its own SOL/USD perp,
//! funds test users, runs the keeper, and prints status.
//!
//!   cargo run --example devnet -- setup-market          # mint, market, fee policies
//!   cargo run --example devnet -- create-vault          # vault in operate mode + SOL/USD listing
//!   cargo run --example devnet -- faucet <pubkey> <usdc>
//!   cargo run --example devnet -- keeper                # cranks, rolls, harvests, retires idle markets
//!   cargo run --example devnet -- accept-governance     # one-time: market authority -> governor PDA
//!   cargo run --example devnet -- status
//!
//! State goes to deploy/devnet.json. The payer/admin keypair is PERCOLATOR_KEYPAIR (default
//! ~/.config/solana/percolator-test/deployer.json); the RPC URL is DEVNET_RPC or the file
//! ~/.config/solana/percolator-test/devnet-rpc.
//!
//! The same tool serves another network (X1 testnet: see deploy/x1-testnet.sh) through
//! PERCOLATOR_MANIFEST (the state file), PERCOLATOR_NETWORK (its label), DEVNET_RPC,
//! PERCOLATOR_KEYPAIR and PERCOLATOR_FAUCET_KEY (the test USDC's mint authority). `create-vault`
//! lists at a Pyth price and so is for Solana only; on X1 a market is opened with the app's
//! scripts, at the reporter's price.

use percolator_prog::{ix::Instruction as ProgIx, state as pstate};
use percolator_vault::{
    client::{self, VaultKeys},
    percolator as perc,
    processor::{InitParams, ListArgs},
    state::{self, VaultState},
};
use serde_json::{json, Value};
use solana_client::rpc_client::RpcClient;
use solana_sdk::{
    commitment_config::CommitmentConfig,
    compute_budget::ComputeBudgetInstruction,
    instruction::{AccountMeta, Instruction},
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{read_keypair_file, Keypair, Signer},
    system_instruction,
    transaction::Transaction,
};
use std::{str::FromStr, thread::sleep, time::Duration};

fn manifest() -> String {
    std::env::var("PERCOLATOR_MANIFEST").unwrap_or_else(|_| "deploy/devnet.json".into())
}
/// Pyth SOL/USD sponsored price account and feed id (same on devnet and mainnet).
const SOL_USD_ACCOUNT: &str = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
const SOL_USD_FEED: &str = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const USDC: u64 = 1_000_000; // 6 decimals
const UNIT: u128 = 1_000_000; // Percolator POS_SCALE

fn rpc() -> RpcClient {
    let url = std::env::var("DEVNET_RPC").ok().unwrap_or_else(|| {
        let f = shellexpand("~/.config/solana/percolator-test/devnet-rpc");
        std::fs::read_to_string(f)
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| "https://api.devnet.solana.com".into())
    });
    RpcClient::new_with_commitment(url, CommitmentConfig::confirmed())
}

fn shellexpand(p: &str) -> String {
    p.replacen('~', &std::env::var("HOME").unwrap(), 1)
}

fn payer() -> Keypair {
    let p = std::env::var("PERCOLATOR_KEYPAIR")
        .unwrap_or_else(|_| shellexpand("~/.config/solana/percolator-test/deployer.json"));
    read_keypair_file(&p).expect("payer keypair")
}

fn send(rpc: &RpcClient, payer: &Keypair, ixs: Vec<Instruction>, extra: &[&Keypair]) -> Result<String, String> {
    let mut signers: Vec<&Keypair> = vec![payer];
    signers.extend_from_slice(extra);
    let bh = rpc.get_latest_blockhash().map_err(|e| e.to_string())?;
    let build = |budget: Vec<Instruction>| {
        let all: Vec<Instruction> = budget.into_iter().chain(ixs.iter().cloned()).collect();
        Transaction::new_signed_with_payer(&all, Some(&payer.pubkey()), &signers, bh)
    };
    let mut tx = build(vec![
        ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
        ComputeBudgetInstruction::set_compute_unit_price(20_000),
    ]);
    // X1 charges 10 lamports for every compute unit a transaction asks for, used or not (0.014
    // XNT at the maximum). With PERCOLATOR_FIT_COMPUTE set, a transaction asks for what a
    // simulation says it uses, plus a fifth, and pays no priority fee.
    if std::env::var("PERCOLATOR_FIT_COMPUTE").is_ok() {
        let sim = rpc.simulate_transaction(&tx).map_err(|e| e.to_string())?.value;
        if let Some(err) = sim.err {
            return Err(format!("{err:?}\n{}", sim.logs.unwrap_or_default().join("\n")));
        }
        let units = sim.units_consumed.map(|u| (u + u / 5 + 10_000).min(1_400_000)).unwrap_or(1_400_000);
        tx = build(vec![ComputeBudgetInstruction::set_compute_unit_limit(units as u32)]);
    }
    rpc.send_and_confirm_transaction(&tx)
        .map(|s| s.to_string())
        .map_err(|e| format!("{e}"))
}

fn load() -> Value {
    std::fs::read_to_string(manifest())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(json!({}))
}
fn save(v: &Value) {
    std::fs::create_dir_all("deploy").unwrap();
    std::fs::write(manifest(), serde_json::to_string_pretty(v).unwrap()).unwrap();
}
fn key(v: &Value, k: &str) -> Pubkey {
    Pubkey::from_str(v[k].as_str().unwrap_or_else(|| panic!("{k} missing from {}", manifest()))).unwrap()
}

fn market_state(rpc: &RpcClient, market: &Pubkey) -> (pstate::WrapperConfigV16, pstate::MarketGroupV16, Vec<u8>) {
    // Retries through RPC rate limits instead of panicking the keeper.
    let mut tries = 0;
    let data = loop {
        match rpc.get_account_data(market) {
            Ok(d) => break d,
            Err(e) if tries < 20 => { tries += 1; eprintln!("market read: {}", e.to_string().lines().next().unwrap_or("")); sleep(Duration::from_millis(1500)); }
            Err(e) => panic!("market account: {e}"),
        }
    };
    let (c, g) = pstate::read_market(&data).expect("decode market");
    (c, g, data)
}

fn prog(ix: ProgIx, accounts: Vec<AccountMeta>) -> Instruction {
    Instruction { program_id: perc::PERCOLATOR_PROGRAM_ID, accounts, data: ix.encode() }
}

/// Current SOL/USD price in collateral atoms per unit (1 unit = 1 SOL, 1 atom = 1e-6 USD).
fn pyth_price_e6(rpc: &RpcClient) -> (u64, i64) {
    let d = rpc.get_account_data(&Pubkey::from_str(SOL_USD_ACCOUNT).unwrap()).unwrap();
    let mut off = 8 + 32;
    off += if d[off] == 1 { 1 } else { 2 };
    off += 32;
    let price = i64::from_le_bytes(d[off..off + 8].try_into().unwrap());
    let expo = i32::from_le_bytes(d[off + 16..off + 20].try_into().unwrap());
    let publish = i64::from_le_bytes(d[off + 20..off + 28].try_into().unwrap());
    let e6 = if expo <= -6 {
        price / 10i64.pow((-6 - expo) as u32)
    } else {
        price * 10i64.pow((expo + 6) as u32)
    };
    (e6 as u64, publish)
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn setup_market(rpc: &RpcClient, admin: &Keypair) {
    let mut m = load();
    // Collateral: a test USDC we can mint freely. An existing one (whose authority is the app's
    // faucet) is kept, so a new market does not strand the faucet.
    let mint_key = if m.get("collateral_mint").and_then(|v| v.as_str()).is_some() {
        key(&m, "collateral_mint")
    } else {
        let mint = Keypair::new();
        let rent = rpc.get_minimum_balance_for_rent_exemption(spl_token::state::Mint::LEN).unwrap();
        send(rpc, admin, vec![
            system_instruction::create_account(&admin.pubkey(), &mint.pubkey(), rent, spl_token::state::Mint::LEN as u64, &spl_token::ID),
            spl_token::instruction::initialize_mint2(&spl_token::ID, &mint.pubkey(), &admin.pubkey(), None, 6).unwrap(),
        ], &[&mint]).expect("create tUSDC mint");
        mint.pubkey()
    };
    println!("tUSDC mint {mint_key}");

    // Market account and Percolator's canonical collateral vault.
    let market = Keypair::new();
    // InitMarket starts with as many asset slots as max_portfolio_assets (below).
    let len = pstate::market_account_len_for_capacity(4).unwrap();
    let rent = rpc.get_minimum_balance_for_rent_exemption(len).unwrap();
    let vault_auth = perc::vault_authority(&market.pubkey());
    send(rpc, admin, vec![
        system_instruction::create_account(&admin.pubkey(), &market.pubkey(), rent, len as u64, &perc::PERCOLATOR_PROGRAM_ID),
        create_ata_idempotent(&admin.pubkey(), &vault_auth, &mint_key),
    ], &[&market]).expect("create market account");
    println!("market {}", market.pubkey());

    // Each trader has one router account per market, so it can hold a few markets at once.
    let init = ProgIx::InitMarket {
        max_portfolio_assets: 4,
        h_min: 0,
        h_max: 6_480_000,
        initial_price: USDC, // asset 0: the USD base unit, pinned at 1.0
        min_nonzero_mm_req: 500,
        min_nonzero_im_req: 600,
        // 5% to open and 2.5% maintenance (20x at most: the router's tiers decide each asset's
        // own limit above these, see percolator_router::levels). PERCOLATOR_IM_BPS / _MM_BPS /
        // _MOVE_BPS override them; the markets made before 2026-10-17 had 10% and 10%.
        maintenance_margin_bps: env_u64("PERCOLATOR_MM_BPS", 250),
        initial_margin_bps: env_u64("PERCOLATOR_IM_BPS", 500),
        max_trading_fee_bps: 10_000,
        trade_fee_base_bps: 0,
        liquidation_fee_bps: 5,
        liquidation_fee_cap: 50 * USDC as u128,
        min_liquidation_abs: 0,
        // Percolator requires the most a price may move in one accrual step (this x
        // max_accrual_dt_slots) plus the liquidation fee to fit in the maintenance margin.
        max_price_move_bps_per_slot: env_u64("PERCOLATOR_MOVE_BPS", 24),
        max_accrual_dt_slots: 10,
        max_abs_funding_e9_per_slot: 0,
        min_funding_lifetime_slots: 10_000_000,
        max_account_b_settlement_chunks: 1,
        max_bankrupt_close_chunks: 1,
        max_bankrupt_close_lifetime_slots: 100,
        public_b_chunk_atoms: percolator::MAX_VAULT_TVL,
        maintenance_fee_per_slot: 0,
    };
    send(rpc, admin, vec![prog(init, vec![
        AccountMeta::new(admin.pubkey(), true),
        AccountMeta::new(market.pubkey(), false),
        AccountMeta::new_readonly(mint_key, false),
    ])], &[]).expect("InitMarket");

    let slot = rpc.get_slot().unwrap();
    let (_, g, data) = market_state(rpc, &market.pubkey());
    let seq = pstate::read_asset_control_sequences(&data, 0).unwrap();
    send(rpc, admin, vec![prog(ProgIx::ConfigureAuthMark {
        asset_index: 0,
        market_id: g.assets[0].market_id,
        now_slot: slot,
        initial_mark_e6: USDC,
        observation_sequence: seq.oracle_observation + 1,
        authority_epoch: seq.authority_epoch,
    }, vec![AccountMeta::new(admin.pubkey(), true), AccountMeta::new(market.pubkey(), false)])], &[])
        .expect("ConfigureAuthMark asset 0");

    // Permissionless listing costs 1 tUSDC (paid into asset-0 insurance); trades pay 5 bps.
    let (_, _, data) = market_state(rpc, &market.pubkey());
    let seq = pstate::read_asset_control_sequences(&data, 0).unwrap();
    send(rpc, admin, vec![
        prog(ProgIx::UpdateMarketInitFeePolicy { min_init_fee: USDC as u128, policy_sequence: seq.market_init_fee + 1, authority_epoch: seq.authority_epoch },
            vec![AccountMeta::new(admin.pubkey(), true), AccountMeta::new(market.pubkey(), false)]),
        prog(ProgIx::UpdateTradeFeePolicy { trade_fee_base_bps: 5, policy_sequence: seq.trade_fee + 1, authority_epoch: seq.authority_epoch },
            vec![AccountMeta::new(admin.pubkey(), true), AccountMeta::new(market.pubkey(), false)]),
    ], &[]).expect("fee policies");

    m["network"] = json!(std::env::var("PERCOLATOR_NETWORK").unwrap_or_else(|_| "devnet".into()));
    m["percolator_program"] = json!(perc::PERCOLATOR_PROGRAM_ID.to_string());
    m["vault_program"] = json!(percolator_vault::id().to_string());
    m["collateral_mint"] = json!(mint_key.to_string());
    m["market"] = json!(market.pubkey().to_string());
    m["percolator_vault"] = json!(client::associated_token_address(&vault_auth, &mint_key).to_string());
    m["percolator_vault_authority"] = json!(vault_auth.to_string());
    m["admin"] = json!(admin.pubkey().to_string());
    save(&m);
    println!("market ready; manifest in {}", manifest());
}

/// What a vault's work pool holds (0 if it is not open).
fn pool_balance(rpc: &RpcClient, k: &client::VaultKeys) -> u64 {
    let pool = percolator_vault::processor::workpool::pool_address(&k.program, &k.vault).0;
    rpc.get_account(&pool).ok().filter(|a| a.data.len() == percolator_vault::processor::workpool::POOL_LEN).map_or(0, |a| u64::from_le_bytes(a.data[40..48].try_into().unwrap()))
}

/// Pays a vault's reporters what its feed's tally credits them (their collateral accounts are
/// created first if missing). Quietly does nothing when nothing is owed.
fn pay_reporters(rpc: &RpcClient, payer: &Keypair, k: &client::VaultKeys, feed: &[u8; 32], mint: &Pubkey) {
    use percolator_vault::reporter;
    let Ok(a) = rpc.get_account(&reporter::tally_address(feed).0) else { return };
    if a.data.len() != reporter::TALLY_LEN || pool_balance(rpc, k) == 0 {
        return;
    }
    let t: reporter::Tally = bytemuck::pod_read_unaligned(&a.data);
    let holders: Vec<Pubkey> = t.keys.iter().copied().filter(|h| *h != Pubkey::default()).collect();
    let mut ixs: Vec<Instruction> = holders.iter().map(|h| create_ata_idempotent(&payer.pubkey(), h, mint)).collect();
    let dests: Vec<Pubkey> = holders.iter().map(|h| client::associated_token_address(h, mint)).collect();
    ixs.push(client::pay_reporters(k, feed, &dests));
    match send(rpc, payer, ixs, &[]) {
        Ok(s) => println!("{} paid its reporters ({s})", k.vault),
        Err(e) if e.contains("0x5615") => {}
        Err(e) => eprintln!("{} pay reporters: {}", k.vault, e.lines().next().unwrap_or("")),
    }
}

fn create_ata_idempotent(payer: &Pubkey, owner: &Pubkey, mint: &Pubkey) -> Instruction {
    Instruction {
        program_id: client::ASSOCIATED_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(client::associated_token_address(owner, mint), false),
            AccountMeta::new_readonly(*owner, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(solana_sdk::system_program::ID, false),
            AccountMeta::new_readonly(spl_token::ID, false),
        ],
        data: vec![1],
    }
}

fn keys(m: &Value, creator: &Pubkey) -> VaultKeys {
    let seed = m["vault_seed"].as_u64().unwrap_or(1);
    VaultKeys::derive(percolator_vault::id(), key(m, "market"), *creator, seed, &key(m, "collateral_mint"))
}

fn faucet(rpc: &RpcClient, admin: &Keypair, to: &Pubkey, amount: u64) -> Pubkey {
    let m = load();
    let mint = key(&m, "collateral_mint");
    let ata = client::associated_token_address(to, &mint);
    // The mint authority moved to a dedicated faucet key (keys/faucet.json) after setup.
    let faucet_key = std::env::var("PERCOLATOR_FAUCET_KEY").unwrap_or_else(|_| "keys/faucet.json".into());
    let authority = read_keypair_file(&faucet_key).unwrap_or_else(|_| admin.insecure_clone());
    send(rpc, admin, vec![
        create_ata_idempotent(&admin.pubkey(), to, &mint),
        spl_token::instruction::mint_to(&spl_token::ID, &mint, &ata, &authority.pubkey(), &[], amount).unwrap(),
    ], &[&authority]).expect("faucet");
    ata
}

fn create_vault(rpc: &RpcClient, admin: &Keypair, seed: u64) {
    let mut m = load();
    let market = key(&m, "market");
    let mint = key(&m, "collateral_mint");
    m["vault_seed"] = json!(seed);
    let (_, g, _) = market_state(rpc, &market);
    let mut feed = [0u8; 32];
    for i in 0..32 {
        feed[i] = u8::from_str_radix(&SOL_USD_FEED[2 * i..2 * i + 2], 16).unwrap();
    }
    let _ = seed;
    let p = InitParams::canonical(feed, 2 * USDC, g.next_market_id);
    let k = VaultKeys::canonical(percolator_vault::id(), market, &feed, &mint);
    send(rpc, admin, vec![client::init_vault(&k, &admin.pubkey(), &mint, &p)], &[]).expect("InitVault");
    println!("vault {}", k.vault);

    let payer_ata = faucet(rpc, admin, &admin.pubkey(), 10 * USDC);
    let (_, g, _) = market_state(rpc, &market);
    let (price, _) = pyth_price_e6(rpc);
    let args = ListArgs {
        asset_index: g.assets.len() as u16,
        market_id: g.next_market_id,
        activation_authority_epoch: 0,
        initial_price: price,
        oracle_observation_sequence: 1,
        oracle_authority_epoch: 0,
    };
    let sig = send(rpc, admin, vec![client::list_asset(&k, &admin.pubkey(), &payer_ata, &[Pubkey::from_str(SOL_USD_ACCOUNT).unwrap()], &args)], &[])
        .expect("ListAsset");
    println!("listed SOL/USD as asset {} ({sig})", args.asset_index);
    m["vault"] = json!(k.vault.to_string());
    m["vault_creator"] = json!(admin.pubkey().to_string());
    m["share_mint"] = json!(k.share_mint.to_string());
    m["buffer"] = json!(k.buffer.to_string());
    m["escrow"] = json!(k.escrow.to_string());
    m["lp_portfolio"] = json!(k.portfolio.to_string());
    m["matcher_delegate"] = json!(k.delegate.to_string());
    m["asset_index"] = json!(args.asset_index);
    m["oracle_account"] = json!(SOL_USD_ACCOUNT);
    save(&m);
}

fn vault_state(rpc: &RpcClient, vault: &Pubkey) -> VaultState {
    let d = rpc.get_account_data(vault).unwrap();
    bytemuck::pod_read_unaligned(&d[state::VAULT_STATE_OFF..])
}

/// Cranks the vault's asset until its accrual clock is current (each crank moves at most
/// `max_accrual_dt_slots`), reading the Pyth account, with the LP portfolio as the target.
const PYTH_PUSH_ORACLE: Pubkey = solana_sdk::pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

/// The Pyth sponsored (shard 0) price account for a feed id.
fn push_feed_account(feed: &[u8; 32]) -> Pubkey {
    Pubkey::find_program_address(&[&0u16.to_le_bytes(), feed], &PYTH_PUSH_ORACLE).0
}

/// Cranks a vault's asset until its accrual clock is current (each crank moves at most
/// `max_accrual_dt_slots`), with the LP portfolio as the target. Vault assets are in
/// authority-mark mode, so a crank reads no oracle: only the router moves the mark.
fn crank_vault(rpc: &RpcClient, payer: &Keypair, market: &Pubkey, v: &VaultState) -> Result<(), String> {
    // Each crank advances accrual by at most max_accrual_dt (10) slots, and a crank with nothing
    // to do fails its transaction, so every transaction carries exactly the cranks it needs: up
    // to 8 (80 slots) on an asset with positions (~125k CU each), up to 30 on an idle one (~45k).
    // An idle asset gets at most 3 transactions per keeper pass, so a long backlog on one never
    // starves assets with positions.
    for pass in 0..40 {
        let now = match rpc.get_slot() {
            Ok(n) => n,
            Err(_) => { sleep(Duration::from_millis(1500)); continue; }
        };
        let (_, g, _) = market_state(rpc, market);
        let a = &g.assets[v.asset_index as usize];
        let last = a.slot_last;
        if last + 2 >= now {
            return Ok(());
        }
        let busy = a.oi_eff_long_q != 0 || a.oi_eff_short_q != 0;
        if !busy && pass >= 3 {
            return Ok(());
        }
        let cap = if busy { 8 } else { 30 };
        let k = ((now - last + 9) / 10).min(cap) as usize;
        let hint = percolator_prog::ix::CrankObservationHint { asset_index: v.asset_index, oracle_accounts: 0 };
        let ix = prog(ProgIx::PermissionlessCrank { now_slot: now, observations: vec![hint] }, vec![
            AccountMeta::new(payer.pubkey(), true),
            AccountMeta::new(*market, false),
            AccountMeta::new(v.lp_portfolio, false),
        ]);
        if let Err(e) = send(rpc, payer, vec![ix; k], &[]) {
            if e.contains("0x16") {
                return Ok(()); // NonProgress: someone else caught it up meanwhile
            }
            if e.contains("429") {
                sleep(Duration::from_millis(1500)); // RPC rate limit: back off, keep catching up
                continue;
            }
            return Err(e);
        }
    }
    Ok(())
}

/// Percolator's market-wide loss-stale flag stays up while any stored position on the asset an
/// instruction last touched holds K/F snapshots from before that asset's last price move, and
/// every price move marks all of them stale. Insurance withdrawals (harvesting, retiring) are
/// refused while it is up, so after bringing an asset current the keeper cranks each portfolio
/// with a stale leg on it, at the same slot, which settles the leg without moving the price.
fn settle_stale_legs(rpc: &RpcClient, payer: &Keypair, market: &Pubkey, v: &VaultState) -> Result<usize, String> {
    use solana_client::{rpc_config::{RpcAccountInfoConfig, RpcProgramAccountsConfig}, rpc_filter::{Memcmp, RpcFilterType}};
    use std::mem::{offset_of, size_of};
    let (_, g, _) = market_state(rpc, market);
    let asset = &g.assets[v.asset_index as usize];
    let cfg = RpcProgramAccountsConfig {
        filters: Some(vec![
            RpcFilterType::DataSize(perc::PORTFOLIO_ACCOUNT_LEN as u64),
            RpcFilterType::Memcmp(Memcmp::new_raw_bytes(perc::PORTFOLIO_MARKET_OFF, market.to_bytes().to_vec())),
        ]),
        account_config: RpcAccountInfoConfig { encoding: Some(solana_account_decoder::UiAccountEncoding::Base64), ..Default::default() },
        ..Default::default()
    };
    let portfolios = rpc.get_program_accounts_with_config(&perc::PERCOLATOR_PROGRAM_ID, cfg).map_err(|e| e.to_string())?;
    let legs = 16 + offset_of!(percolator::PortfolioAccountV16Account, legs);
    let leg_len = size_of::<percolator::PortfolioLegV16Account>();
    let rd_u64 = |d: &[u8], o: usize| u64::from_le_bytes(d[o..o + 8].try_into().unwrap());
    let mut stale = Vec::new();
    for (key, acct) in portfolios {
        let d = &acct.data;
        for i in 0..percolator::V16_MAX_PORTFOLIO_ASSETS_N {
            let l = legs + i * leg_len;
            if d.len() < l + leg_len
                || d[l + offset_of!(percolator::PortfolioLegV16Account, active)] != 1
                || u32::from_le_bytes(d[l + 1..l + 5].try_into().unwrap()) != v.asset_index as u32
            {
                continue;
            }
            let snap = rd_u64(d, l + offset_of!(percolator::PortfolioLegV16Account, kf_epoch_snap));
            let epoch = if d[l + offset_of!(percolator::PortfolioLegV16Account, side)] == 0 { asset.kf_epoch_long } else { asset.kf_epoch_short };
            if snap < epoch {
                stale.push(key);
            }
        }
    }
    let now = rpc.get_slot().map_err(|e| e.to_string())?;
    let hint = percolator_prog::ix::CrankObservationHint { asset_index: v.asset_index, oracle_accounts: 0 };
    let n = stale.len();
    for chunk in stale.chunks(8) {
        let ixs = chunk.iter().map(|pf| prog(ProgIx::PermissionlessCrank { now_slot: now, observations: vec![hint.clone()] }, vec![
            AccountMeta::new(payer.pubkey(), true),
            AccountMeta::new(*market, false),
            AccountMeta::new(*pf, false),
        ])).collect();
        if let Err(e) = send(rpc, payer, ixs, &[]) {
            if !e.contains("0x16") {
                return Err(e); // NonProgress just means someone settled a leg meanwhile
            }
        }
    }
    Ok(n)
}

/// Retires an operate-mode market nobody provides liquidity to, once the program allows it
/// (no shares, no requests, listed `RETIRE_IDLE_EPOCHS` epochs ago), so its slot can be reused.
/// Only possible once the program's governor PDA is the market's authority. `Err` carries the
/// reason it was not attempted, or the failure.
fn maybe_retire(rpc: &RpcClient, payer: &Keypair, k: &VaultKeys, v: &VaultState, now: u64) -> Result<String, String> {
    let idle_since = v.listed_slot.saturating_add(v.epoch_len_slots.saturating_mul(percolator_vault::processor::RETIRE_IDLE_EPOCHS));
    if v.mode != state::MODE_OPERATE || v.pending_deposit_assets != 0 || v.pending_withdraw_shares != 0 {
        return Err("not idle: requests pending".into());
    }
    if now < idle_since {
        return Err(format!("not idle: listed too recently ({} slots left)", idle_since - now));
    }
    let (cfg, _, data) = market_state(rpc, &k.market);
    if cfg.marketauth != state::governor_address(&percolator_vault::id(), &k.market).0.to_bytes() {
        return Err("governor is not the market authority".into());
    }
    let supply = rpc.get_token_supply(&k.share_mint).map_err(|e| e.to_string())?.amount;
    if supply != "0" {
        return Err(format!("not idle: {supply} shares outstanding"));
    }
    let asset_epoch = pstate::read_asset_control_sequences(&data, v.asset_index as usize).map_err(|e| format!("{e:?}"))?.authority_epoch;
    let market_epoch = pstate::read_asset_control_sequences(&data, 0).map_err(|e| format!("{e:?}"))?.authority_epoch;
    // Percolator only lets a market go that is accrued to the present (LockActive otherwise), and
    // an idle one is kept some tens of slots behind: the cranks that bring it up to date go in
    // the same transaction, in front of the retirement.
    let slot = rpc.get_slot().map_err(|e| e.to_string())?;
    let (_, g, _) = market_state(rpc, &k.market);
    let last = g.assets[v.asset_index as usize].slot_last;
    let cranks = (slot.saturating_sub(last) as usize).div_ceil(10);
    if cranks > 30 {
        return Err(format!("not yet: {} slots behind", slot - last));
    }
    let hint = percolator_prog::ix::CrankObservationHint { asset_index: v.asset_index, oracle_accounts: 0 };
    let crank = prog(ProgIx::PermissionlessCrank { now_slot: slot, observations: vec![hint] }, vec![
        AccountMeta::new(payer.pubkey(), true),
        AccountMeta::new(k.market, false),
        AccountMeta::new(v.lp_portfolio, false),
    ]);
    let mut ixs = vec![crank; cranks];
    ixs.push(client::retire_market(k, asset_epoch, market_epoch));
    send(rpc, payer, ixs, &[])
}

/// Renews Percolator's time-limited approval of the vault as its portfolio's matcher. A roll renews
/// it too, but a vault holding a position cannot roll, and without the approval no trade fills.
fn refresh_matcher(rpc: &RpcClient, payer: &Keypair, k: &VaultKeys) -> Result<String, String> {
    let (_, g, _) = market_state(rpc, &k.market);
    send(rpc, payer, vec![client::refresh_matcher(k, g.next_market_id)], &[])
}

/// Renews every vault's matcher approval now.
fn refresh_matchers(rpc: &RpcClient, payer: &Keypair) {
    for (k, v) in all_vaults(rpc) {
        match refresh_matcher(rpc, payer, &k) {
            Ok(s) => println!("{} asset {}: matcher approval renewed ({s})", k.vault, { v.asset_index }),
            Err(e) => println!("{} asset {}: {}", k.vault, { v.asset_index }, e.lines().next().unwrap_or("")),
        }
    }
}

/// Retires every idle market now, printing why the others stay.
fn retire_idle(rpc: &RpcClient, payer: &Keypair) {
    let now = rpc.get_slot().unwrap();
    for (k, v) in all_vaults(rpc) {
        match maybe_retire(rpc, payer, &k, &v, now) {
            Ok(s) => println!("{} asset {}: retired ({s})", k.vault, { v.asset_index }),
            // RETIRE_LOGS=1 prints the programs' own log lines for a refusal, not only its code.
            Err(e) if std::env::var("RETIRE_LOGS").is_ok() => println!("{} asset {}: {}", k.vault, { v.asset_index }, e),
            Err(e) => println!("{} asset {}: {}", k.vault, { v.asset_index }, e.lines().next().unwrap_or("")),
        }
    }
}

/// Brings the market's trade fee to the vault program's value (anyone may send this).
fn set_trade_fee(rpc: &RpcClient, payer: &Keypair, market: &Pubkey) {
    let (_, _, data) = market_state(rpc, market);
    let seq = pstate::read_asset_control_sequences(&data, 0).unwrap();
    let ix = client::set_trade_fee(&percolator_vault::id(), market, seq.authority_epoch, seq.trade_fee + 1);
    match send(rpc, payer, vec![ix], &[]) {
        Ok(s) => println!("trade fee is now {} bps a side ({s})", percolator_vault::processor::CANON_TRADE_FEE_BPS),
        Err(e) => eprintln!("set trade fee: {e}"),
    }
}

/// One-time: makes the program's governor PDA the market authority (the payer must hold it now).
fn accept_governance(rpc: &RpcClient, admin: &Keypair, market: &Pubkey) {
    let (_, _, data) = market_state(rpc, market);
    let epoch = pstate::read_asset_control_sequences(&data, 0).unwrap().authority_epoch;
    let ix = client::accept_governance(&percolator_vault::id(), &admin.pubkey(), market, epoch);
    match send(rpc, admin, vec![ix], &[]) {
        Ok(s) => println!("governor {} is now the market authority ({s})", state::governor_address(&percolator_vault::id(), market).0),
        Err(e) => eprintln!("accept governance: {e}"),
    }
}

fn crank(rpc: &RpcClient, payer: &Keypair, m: &Value, v: &VaultState) -> Result<(), String> {
    crank_vault(rpc, payer, &key(m, "market"), v)
}

/// Every active vault of the program, with its keys.
fn all_vaults(rpc: &RpcClient) -> Vec<(VaultKeys, VaultState)> {
    use solana_client::{rpc_config::{RpcAccountInfoConfig, RpcProgramAccountsConfig}, rpc_filter::RpcFilterType};
    let cfg = RpcProgramAccountsConfig {
        filters: Some(vec![RpcFilterType::DataSize(state::VAULT_ACCOUNT_LEN as u64)]),
        account_config: RpcAccountInfoConfig { encoding: Some(solana_account_decoder::UiAccountEncoding::Base64), ..Default::default() },
        ..Default::default()
    };
    let accs = rpc.get_program_accounts_with_config(&percolator_vault::id(), cfg).unwrap_or_default();
    let market = load().get("market").and_then(|v| v.as_str()).and_then(|s| Pubkey::from_str(s).ok());
    accs.into_iter()
        .filter_map(|(k, a)| {
            let v: VaultState = bytemuck::pod_read_unaligned(&a.data[state::VAULT_STATE_OFF..]);
            if v.magic != state::VAULT_MAGIC || v.status != state::STATUS_ACTIVE || market.is_some_and(|m| m != v.market) {
                return None;
            }
            let keys = if v.vault_kind == state::KIND_CANONICAL {
                VaultKeys::canonical(percolator_vault::id(), v.market, &v.oracle_feeds[0], &v.collateral_mint)
            } else {
                VaultKeys::derive(percolator_vault::id(), v.market, v.creator, v.seed, &v.collateral_mint)
            };
            (keys.vault == k).then_some((keys, v))
        })
        .collect()
}

fn keeper(rpc: &RpcClient, payer: &Keypair) {
    let mut tick: u64 = 0;
    let mut vaults = all_vaults(rpc);
    loop {
        tick += 1;
        if tick % 30 == 1 {
            vaults = all_vaults(rpc);
            println!("servicing {} vault(s)", vaults.len());
        }
        // While any trade is queued, cranking is the executor's: it puts the exact cranks a fill
        // needs in the fill's own transaction, and a crank landing in between makes one of those
        // a no-op, which fails the whole fill.
        let books: Vec<Pubkey> = vaults.iter().map(|(k, _)| percolator_vault::router_book(&k.vault)).collect();
        let queued = rpc.get_multiple_accounts(&books).map(|accs| accs.iter().flatten()
            .any(|a| a.data.get(percolator_vault::ROUTER_BOOK_LEN_OFF).is_some_and(|n| *n != 0))).unwrap_or(false);
        for (k, _) in vaults.clone() {
            let d = match rpc.get_account_data(&k.vault) { Ok(d) => d, Err(_) => continue };
            let v: VaultState = bytemuck::pod_read_unaligned(&d[state::VAULT_STATE_OFF..]);
            if v.status != state::STATUS_ACTIVE {
                continue;
            }
            let now = rpc.get_slot().unwrap_or(0);
            // Assets with positions are kept current every pass. Idle assets are kept within 40
            // slots: the first trade on an asset must bring it current in its own transaction, and
            // one that fell thousands of slots behind could never be traded again.
            // Only canonical markets are kept current while idle (old creator vaults are not).
            let lag = market_state(rpc, &k.market).1.assets.get(v.asset_index as usize)
                .map(|a| if a.oi_eff_long_q != 0 || a.oi_eff_short_q != 0 { u64::MAX }
                    else if v.vault_kind == state::KIND_CANONICAL && std::env::var("PERCOLATOR_SKIP_IDLE").is_err() { now.saturating_sub(a.slot_last) } else { 0 })
                .unwrap_or(0);
            if lag > 40 && !queued {
                if let Err(e) = crank_vault(rpc, payer, &k.market, &v) {
                    eprintln!("{} crank: {}", k.vault, e.lines().next().unwrap_or(""));
                } else if lag == u64::MAX && tick % 5 == 0 {
                    match settle_stale_legs(rpc, payer, &k.market, &v) {
                        Ok(0) => {}
                        Ok(n) => println!("{} settled {n} stale position(s)", k.vault),
                        Err(e) => eprintln!("{} settle: {}", k.vault, e.lines().next().unwrap_or("")),
                    }
                }
            }
            // The approval lasts matcher_ttl_slots (about 14 hours on devnet); renew it every
            // 30 minutes so a vault that cannot roll (it holds a position) keeps trading.
            if tick % 120 == 2 {
                if let Err(e) = refresh_matcher(rpc, payer, &k) {
                    eprintln!("{} refresh matcher: {}", k.vault, e.lines().next().unwrap_or(""));
                }
            }
            // Hourly: pay the reporters from the vault's work pool.
            if tick % 240 == 3 {
                pay_reporters(rpc, payer, &k, &v.oracle_feeds[0], &v.collateral_mint);
            }
            if tick % 15 == 0 {
                match maybe_retire(rpc, payer, &k, &v, now) {
                    Ok(s) => {
                        println!("{} retired idle market on asset {} ({s})", k.vault, { v.asset_index });
                        continue;
                    }
                    Err(e) if e.starts_with("not idle") || e.starts_with("governor") => {}
                    Err(e) => eprintln!("{} retire: {}", k.vault, e.lines().next().unwrap_or("")),
                }
            }
            // Deposits and withdrawals wait on the roll, and until it happens the vault only takes
            // trades that reduce its position, so a flat vault with requests is rolled on the first
            // pass after its epoch ends. A roll fails while the vault holds a position, and one
            // with no requests is not urgent: those are retried every 10th pass.
            // Once the epoch is overdue by `UNWIND_GRACE_EPOCHS` epochs the vault may close its own position
            // (Unwind), so that is urgent as well.
            let overdue = now >= percolator_vault::processor::unwind_allowed_slot(&v);
            // With a position open the epoch is settled through the router (the executor queues
            // it); the keeper only rolls flat vaults, and unwinds one that has to get flat.
            let has_requests = v.pending_deposit_assets != 0 || v.pending_withdraw_shares != 0;
            let settled_by_router = v.inventory != 0 && v.needs_flat == 0;
            let urgent = has_requests && (v.inventory == 0 || overdue);
            let epoch_over = now >= v.epoch_start_slot + v.epoch_len_slots && !settled_by_router && (urgent || tick % 10 == 0);
            if tick % 15 != 0 && !epoch_over {
                continue;
            }
            let (_, g, data) = market_state(rpc, &k.market);
            let base = perc::MARKET_SLOTS_OFF + v.asset_index as usize * perc::MARKET_ASSET_SLOT_LEN + 512;
            let rd = |o: usize| u128::from_le_bytes(data[base + o..base + o + 16].try_into().unwrap());
            let remaining = (rd(515) + rd(531)).saturating_sub(rd(547) + rd(563));
            if remaining > v.insurance_floor as u128 + USDC as u128 {
                let seq = pstate::read_asset_control_sequences(&data, v.asset_index as usize).unwrap();
                // Fees stay with the vault; up to 10% go to its work pool (opened first if needed).
                let pool = percolator_vault::processor::workpool::pool_address(&k.program, &k.vault).0;
                if rpc.get_account(&pool).is_err() {
                    let _ = send(rpc, payer, vec![client::open_work_pool(&k, &payer.pubkey(), &v.oracle_feeds[0])], &[]);
                }
                match send(rpc, payer, vec![client::harvest_fees(&k, seq.authority_epoch, u64::MAX)], &[]) {
                    Ok(s) => println!("{} harvested fees ({s})", k.vault),
                    Err(e) => eprintln!("{} harvest: {}", k.vault, e.lines().next().unwrap_or("")),
                }
            }
            if epoch_over {
                let _ = send(rpc, payer, vec![client::convert_pnl(&k)], &[]);
                // Keeper pay from the vault's work pool, in the same transaction as the roll.
                let roll = client::roll_epoch(&k, &payer.pubkey(), v.epoch, g.next_market_id);
                let paid = pool_balance(rpc, &k) > 0
                    && send(rpc, payer, vec![roll.clone(), client::claim_keeper_pay(&k, &client::associated_token_address(&payer.pubkey(), &v.collateral_mint))], &[]).is_ok();
                match if paid { Ok("with keeper pay".to_string()) } else { send(rpc, payer, vec![roll], &[]) } {
                    Ok(s) => println!("{} rolled epoch {} ({s})", k.vault, { v.epoch }),
                    Err(e) => {
                        eprintln!("{} roll: {}", k.vault, e.lines().next().unwrap_or(""));
                        if overdue {
                            match send(rpc, payer, vec![client::unwind(&k)], &[]) {
                                Ok(s) => println!("{} closed its position so epoch {} can settle ({s})", k.vault, { v.epoch }),
                                Err(e) => eprintln!("{} unwind: {}", k.vault, e.lines().next().unwrap_or("")),
                            }
                        }
                    }
                }
            }
        }
        sleep(Duration::from_secs(15)); // epochs are ~6 minutes; this keeps the keeper inside public RPC limits
    }
}

fn status(rpc: &RpcClient) {
    let m = load();
    let creator = key(&m, "vault_creator");
    let k = keys(&m, &creator);
    let v = vault_state(rpc, &k.vault);
    let (price, publish) = pyth_price_e6(rpc);
    let (_, g, _) = market_state(rpc, &k.market);
    let a = &g.assets[v.asset_index as usize];
    println!("vault {} status {} epoch {} inventory {} fills {} harvested {}", k.vault, { v.status }, { v.epoch }, { v.inventory }, { v.total_fills }, { v.total_fees_harvested });
    println!("asset {} effective {} target {} slot_last {} | pyth {} (publish {})", { v.asset_index }, a.effective_price, a.raw_oracle_target_price, a.slot_last, price, publish);
    println!("buffer {} reserved {} pending dep {} pending wd {}", rpc.get_token_account_balance(&k.buffer).map(|b| b.amount).unwrap_or_default(), { v.reserved_assets }, { v.pending_deposit_assets }, { v.pending_withdraw_shares });
}

/// The admin acting as a depositor (for seeding and demos).
fn user_op(rpc: &RpcClient, user: &Keypair, op: &str, amount: f64) {
    let m = load();
    let k = keys(&m, &key(&m, "vault_creator"));
    let mint = key(&m, "collateral_mint");
    let collateral = client::associated_token_address(&user.pubkey(), &mint);
    let shares = client::associated_token_address(&user.pubkey(), &k.share_mint);
    let ix = match op {
        "deposit" => {
            faucet(rpc, user, &user.pubkey(), (amount * USDC as f64) as u64);
            client::request_deposit(&k, &user.pubkey(), &collateral, (amount * USDC as f64) as u64)
        }
        "withdraw" => client::request_withdraw(&k, &user.pubkey(), &shares, amount as u64),
        _ => {
            send(rpc, user, vec![create_ata_idempotent(&user.pubkey(), &user.pubkey(), &k.share_mint)], &[]).unwrap();
            client::claim(&k, &user.pubkey(), amount as u64, &collateral, &shares)
        }
    };
    println!("{op}: {}", send(rpc, user, vec![ix], &[]).unwrap_or_else(|e| e));
}

/// The admin trades `units` SOL (positive = long) against the vault through Percolator.
fn trade(rpc: &RpcClient, taker: &Keypair, units: f64) {
    let mut m = load();
    let k = keys(&m, &key(&m, "vault_creator"));
    let mint = key(&m, "collateral_mint");
    let asset = m["asset_index"].as_u64().unwrap() as u16;
    let pf = if let Some(p) = m["taker_portfolio"].as_str() {
        Pubkey::from_str(p).unwrap()
    } else {
        // Create, initialize and fund a taker portfolio.
        let kp = Keypair::new();
        let len = perc::PORTFOLIO_ACCOUNT_LEN;
        let rent = rpc.get_minimum_balance_for_rent_exemption(len).unwrap();
        send(rpc, taker, vec![
            system_instruction::create_account(&taker.pubkey(), &kp.pubkey(), rent, len as u64, &perc::PERCOLATOR_PROGRAM_ID),
            perc::init_portfolio(&taker.pubkey(), &k.market, &kp.pubkey()),
        ], &[&kp]).expect("taker portfolio");
        let src = faucet(rpc, taker, &taker.pubkey(), 1_000 * USDC);
        let d = rpc.get_account_data(&kp.pubkey()).unwrap();
        let id = u64::from_le_bytes(d[perc::PORTFOLIO_ID_OFF..perc::PORTFOLIO_ID_OFF + 8].try_into().unwrap());
        let seq = u64::from_le_bytes(d[perc::PORTFOLIO_SEQUENCE_OFF..perc::PORTFOLIO_SEQUENCE_OFF + 8].try_into().unwrap());
        send(rpc, taker, vec![perc::deposit(&taker.pubkey(), &k.market, &kp.pubkey(), &src, &k.percolator_vault, id, seq, (1_000 * USDC) as u128)], &[])
            .expect("taker deposit");
        m["taker_portfolio"] = json!(kp.pubkey().to_string());
        save(&m);
        kp.pubkey()
    };
    let v = vault_state(rpc, &k.vault);
    crank(rpc, taker, &m, &v).ok();
    let read = |key: &Pubkey| {
        let d = rpc.get_account_data(key).unwrap();
        let control = u64::from_le_bytes(d[perc::PORTFOLIO_MATCHER_CONTROL_OFF..perc::PORTFOLIO_MATCHER_CONTROL_OFF + 8].try_into().unwrap());
        (
            u64::from_le_bytes(d[perc::PORTFOLIO_ID_OFF..perc::PORTFOLIO_ID_OFF + 8].try_into().unwrap()),
            (control >> 1) & ((1u64 << 49) - 1),
            u64::from_le_bytes(d[perc::PORTFOLIO_SEQUENCE_OFF..perc::PORTFOLIO_SEQUENCE_OFF + 8].try_into().unwrap()),
        )
    };
    let (a_id, a_epoch, _) = read(&pf);
    let (b_id, b_epoch, b_seq) = read(&k.portfolio);
    let (_, g, _) = market_state(rpc, &k.market);
    let ix = prog(ProgIx::TradeCpi {
        account_a_portfolio_id: a_id,
        account_a_position_epoch: a_epoch,
        account_b_portfolio_id: b_id,
        account_b_position_epoch: b_epoch,
        account_b_matcher_sequence: b_seq,
        asset_index: asset,
        market_id: g.assets[asset as usize].market_id,
        size_q: (units * UNIT as f64) as i128,
        fee_bps: 10_000,
        limit_price: 0,
        backing_fee_cap_bps: 0,
    }, vec![
        AccountMeta::new(taker.pubkey(), true),
        AccountMeta::new(k.market, false),
        AccountMeta::new(pf, false),
        AccountMeta::new(k.portfolio, false),
        AccountMeta::new_readonly(k.program, false),
        AccountMeta::new(k.vault, false),
        AccountMeta::new_readonly(k.delegate, false),
    ]);
    let _ = mint;
    println!("trade {units} SOL: {}", send(rpc, taker, vec![ix], &[]).unwrap_or_else(|e| e));
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let rpc = rpc();
    let admin = payer();
    match args.get(1).map(String::as_str) {
        Some("setup-market") => setup_market(&rpc, &admin),
        Some("create-vault") => create_vault(&rpc, &admin, args.get(2).map(|s| s.parse().unwrap()).unwrap_or(1)),
        Some("deposit") => user_op(&rpc, &admin, "deposit", args[2].parse::<f64>().unwrap()),
        Some("withdraw") => user_op(&rpc, &admin, "withdraw", args[2].parse::<f64>().unwrap()),
        Some("claim") => user_op(&rpc, &admin, "claim", args[2].parse::<f64>().unwrap()),
        Some("trade") => trade(&rpc, &admin, args[2].parse::<f64>().unwrap()),
        Some("faucet") => {
            let to = Pubkey::from_str(&args[2]).unwrap();
            let usdc: u64 = args[3].parse().unwrap();
            println!("{}", faucet(&rpc, &admin, &to, usdc * USDC));
        }
        Some("keeper") => keeper(&rpc, &admin),
        Some("retire-idle") => retire_idle(&rpc, &admin),
        Some("refresh-matchers") => refresh_matchers(&rpc, &admin),
        Some("accept-governance") => accept_governance(&rpc, &admin, &key(&load(), "market")),
        Some("set-trade-fee") => set_trade_fee(&rpc, &admin, &key(&load(), "market")),
        Some("status") => status(&rpc),
        _ => eprintln!("usage: devnet setup-market | create-vault | faucet <pubkey> <usdc> | keeper | accept-governance | set-trade-fee | retire-idle | refresh-matchers | status"),
    }
}
