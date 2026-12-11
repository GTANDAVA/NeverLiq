#![no_std]
//! Demo price feed (testnet only).
//!
//! Speaks the same SEP-40 language as Reflector (`lastprice`, `decimals`,
//! `resolution`), so a Blend pool can read it. The admin sets prices by hand:
//! that is how the demo makes a price drop on purpose.
//! On mainnet, pools read Reflector instead; this contract is never used there.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, Symbol,
};

/// SEP-40 asset identifier.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Decimals,
    Resolution,
    Price(Asset),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidPrice = 1,
}

#[contractevent]
pub struct PriceSet {
    #[topic]
    pub asset: Asset,
    pub price: i128,
}

const DAY_IN_LEDGERS: u32 = 17_280;

#[contract]
pub struct PriceFeed;

#[contractimpl]
impl PriceFeed {
    pub fn __constructor(env: Env, admin: Address, decimals: u32, resolution: u32) {
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Decimals, &decimals);
        s.set(&DataKey::Resolution, &resolution);
    }

    /// Admin only: set the price of a Stellar asset (a token contract address).
    pub fn set_price(env: Env, asset: Address, price: i128) -> Result<(), Error> {
        Self::store(&env, Asset::Stellar(asset), price)
    }

    /// Admin only: set the price of an asset that is not a Stellar token, by its symbol
    /// (SEP-40 `Other`, as Reflector does), e.g. a stock such as NVDA pushed by the price robot.
    pub fn set_symbol_price(env: Env, symbol: Symbol, price: i128) -> Result<(), Error> {
        Self::store(&env, Asset::Other(symbol), price)
    }

    // ----- SEP-40 read side -----

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage().persistent().get(&DataKey::Price(asset))
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Decimals).unwrap()
    }

    pub fn resolution(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Resolution).unwrap()
    }
}

impl PriceFeed {
    fn store(env: &Env, key: Asset, price: i128) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        if price <= 0 {
            return Err(Error::InvalidPrice);
        }
        let data = PriceData {
            price,
            timestamp: env.ledger().timestamp(),
        };
        env.storage().persistent().set(&DataKey::Price(key.clone()), &data);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Price(key.clone()), 30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
        env.storage().instance().extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
        PriceSet { asset: key, price }.publish(env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
