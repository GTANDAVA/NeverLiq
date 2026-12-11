//! Interfaces the engine reads: a Shield account, a Blend v2 pool, a SEP-40 oracle.
//! Types mirror the originals (same names and fields) so they encode identically.

use soroban_sdk::{contractclient, contracttype, Address, Env, Map, Symbol, Vec};

// ----- Shield account -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub engine: Address,
    pub pool: Address,
    pub collateral: Address,
    pub debt: Address,
}

#[allow(dead_code)]
#[contractclient(name = "ShieldClient")]
pub trait ShieldAccount {
    fn config(env: Env) -> Config;
    /// 0 = Blend position, 1 = EquitX CDP. Shields without it are Blend.
    fn kind(env: Env) -> u32;
    /// Returns the new position (Blend) or CDP (EquitX): read as a raw value.
    fn rescue(env: Env, rescuer: Address, debt_repaid: i128, collateral_out: i128) -> soroban_sdk::Val;
}

// ----- Blend v2 pool -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Positions {
    pub collateral: Map<u32, i128>,
    pub liabilities: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolConfig {
    pub bstop_rate: u32,
    pub max_positions: u32,
    pub min_collateral: i128,
    pub oracle: Address,
    pub status: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveConfig {
    pub c_factor: u32,
    pub decimals: u32,
    pub enabled: bool,
    pub index: u32,
    pub l_factor: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_three: u32,
    pub r_two: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub util: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveData {
    pub b_rate: i128,
    pub b_supply: i128,
    pub backstop_credit: i128,
    pub d_rate: i128,
    pub d_supply: i128,
    pub ir_mod: i128,
    pub last_time: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

#[allow(dead_code)]
#[contractclient(name = "PoolClient")]
pub trait BlendPool {
    fn get_config(env: Env) -> PoolConfig;
    fn get_reserve_list(env: Env) -> Vec<Address>;
    fn get_reserve(env: Env, asset: Address) -> Reserve;
    fn get_positions(env: Env, address: Address) -> Positions;
}

// ----- SEP-40 oracle (Reflector, demo price feed) -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}

// ----- EquitX xAsset (collateralized debt positions) -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CDPStatus {
    Open,
    Insolvent,
    Frozen,
    Closed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Interest {
    pub amount: i128,
    pub paid: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CDPContract {
    pub accrued_interest: Interest,
    pub asset_lent: i128,
    pub collateralization_ratio: u32,
    pub last_interest_time: u64,
    pub lender: Address,
    pub status: CDPStatus,
    pub xlm_deposited: i128,
}

#[allow(dead_code)]
#[contractclient(name = "XAssetClient")]
pub trait XAsset {
    fn cdp(env: Env, lender: Address) -> CDPContract;
    fn lastprice_xlm(env: Env) -> PriceData;
    fn lastprice_asset(env: Env) -> PriceData;
    fn decimals_xlm_feed(env: Env) -> u32;
    fn decimals_asset_feed(env: Env) -> u32;
    /// Basis points (11000 = 110 %).
    fn minimum_collateralization_ratio(env: Env) -> u32;
}
