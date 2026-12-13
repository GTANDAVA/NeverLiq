//! Interfaces the vault talks to: the rescue engine, a Shield account, a SEP-40
//! oracle. Types mirror the originals (same names and fields).

use soroban_sdk::{contractclient, contracttype, Address, Env, Map, Symbol};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub fee: i128,
    pub fee_cap: i128,
    pub protocol_fee: i128,
    pub debt_repaid: i128,
    pub collateral_out: i128,
    pub protocol_out: i128,
    pub hf_before: i128,
}

#[allow(dead_code)]
#[contractclient(name = "EngineClient")]
pub trait RescueEngine {
    fn quote(env: Env, shield: Address) -> Quote;
    fn accept(env: Env, shield: Address, rescuer: Address, max_fee: i128) -> Quote;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub engine: Address,
    pub pool: Address,
    pub collateral: Address,
    pub debt: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Positions {
    pub collateral: Map<u32, i128>,
    pub liabilities: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[allow(dead_code)]
#[contractclient(name = "ShieldClient")]
pub trait ShieldAccount {
    fn config(env: Env) -> Config;
}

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
