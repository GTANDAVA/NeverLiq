#![no_std]
//! Price drop for everyone (testnet demo).
//!
//! Stands between Reflector and the price adapter, for one symbol (XLM). It
//! answers with Reflector's live price. Anyone can call `drop`: for a fixed
//! time the price is shown lower by a fixed percentage, then the live price
//! comes back by itself. So a visitor can see a rescue without our keys.
//!
//! There is no admin: nobody can change the size, the length or the source.
//! While a drop runs, `drop` changes nothing, so it cannot be prolonged.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    Env, Symbol,
};

/// SEP-40 asset identifier (same as Reflector).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record (same as Reflector).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "ReflectorClient")]
pub trait Reflector {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub reflector: Address,
    pub symbol: Symbol,
    /// Size of the drop, e.g. 2400 = 24 %.
    pub bps: u32,
    /// How long a drop lasts, in seconds.
    pub seconds: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Until,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidConfig = 1,
}

#[contractevent]
pub struct PriceDropped {
    #[topic]
    pub symbol: Symbol,
    pub bps: u32,
    pub until: u64,
}

const MAX_BPS: u32 = 5_000;
const MAX_SECONDS: u64 = 3_600;
const DAY_IN_LEDGERS: u32 = 17_280;

#[contract]
pub struct PriceDrop;

#[contractimpl]
impl PriceDrop {
    pub fn __constructor(
        env: Env,
        reflector: Address,
        symbol: Symbol,
        bps: u32,
        seconds: u64,
    ) -> Result<(), Error> {
        if bps == 0 || bps > MAX_BPS || seconds == 0 || seconds > MAX_SECONDS {
            return Err(Error::InvalidConfig);
        }
        env.storage().instance().set(&DataKey::Config, &Config { reflector, symbol, bps, seconds });
        bump(&env);
        Ok(())
    }

    /// Start a drop, or leave the one that runs as it is. Returns when it ends.
    pub fn drop(env: Env) -> u64 {
        let running = Self::until(env.clone());
        if running > 0 {
            return running;
        }
        let c = Self::config(env.clone());
        let until = env.ledger().timestamp() + c.seconds;
        env.storage().instance().set(&DataKey::Until, &until);
        bump(&env);
        PriceDropped { symbol: c.symbol, bps: c.bps, until }.publish(&env);
        until
    }

    /// When the running drop ends (ledger time), 0 if the price is the live one.
    pub fn until(env: Env) -> u64 {
        let until: u64 = env.storage().instance().get(&DataKey::Until).unwrap_or(0);
        if until > env.ledger().timestamp() {
            until
        } else {
            0
        }
    }

    pub fn config(env: Env) -> Config {
        env.storage().instance().get(&DataKey::Config).unwrap()
    }

    // ----- what the price adapter reads (same as Reflector) -----

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let c = Self::config(env.clone());
        let mut p = ReflectorClient::new(&env, &c.reflector).lastprice(&asset)?;
        if asset == Asset::Other(c.symbol) && Self::until(env) > 0 {
            p.price = p.price.checked_mul(10_000 - c.bps as i128)? / 10_000;
        }
        Some(p)
    }

    pub fn decimals(env: Env) -> u32 {
        let c = Self::config(env.clone());
        ReflectorClient::new(&env, &c.reflector).decimals()
    }
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(30 * DAY_IN_LEDGERS, 120 * DAY_IN_LEDGERS);
}

#[cfg(test)]
mod test;
