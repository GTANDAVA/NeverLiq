#![no_std]
//! Price adapter: Reflector prices for NeverLiq and its Blend pools.
//!
//! Blend asks a price for a token *contract* (`Asset::Stellar(address)`).
//! Reflector publishes prices by *symbol* (`Asset::Other("XLM")`, 14 decimals).
//! This adapter translates: each token address gets a route
//! (Reflector oracle + symbol + factor), and the answer is given in 7 decimals.
//!
//! Examples on testnet:
//!   XLM   -> Reflector CEX/DEX feed, "XLM"
//!   USDC  -> Reflector CEX/DEX feed, "USDC"
//!   CETES -> Reflector FX feed, "MXN" x factor (CETES are Mexican peso bonds)
//!
//! EquitX asks by symbol (`Other("XLM")`, `Other("BTC")`): `set_alias` maps a
//! symbol to a token address, so both protocols read the same price.
//!
//! Prices older than `max_age` seconds are refused (no price = no borrowing,
//! no rescue), so a stopped oracle can never be used to fake a rescue.
//!
//! Demo stress (testnet): the admin can apply a shock, e.g. -24 %, on top of
//! the live Reflector price, to show a rescue without waiting for a crash.
//! The shock is public on-chain (`shock`) and emits an event every time.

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

/// Where the price of one token comes from.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Route {
    /// Reflector oracle contract.
    pub oracle: Address,
    /// Reflector symbol, e.g. "XLM".
    pub symbol: Symbol,
    /// Multiplier with 7 decimals (1_0000000 = 1.0).
    pub factor: i128,
}

/// The part of the Reflector interface the adapter uses.
#[contractclient(name = "ReflectorClient")]
pub trait Reflector {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    MaxAge,
    Route(Address),
    Shock(Address),
    Alias(Symbol),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidFactor = 1,
    ShockTooLarge = 2,
    InvalidMaxAge = 3,
}

#[contractevent]
pub struct RouteSet {
    #[topic]
    pub asset: Address,
    pub oracle: Address,
    pub symbol: Symbol,
    pub factor: i128,
}

#[contractevent]
pub struct AliasSet {
    #[topic]
    pub symbol: Symbol,
    pub asset: Address,
}

#[contractevent]
pub struct ShockSet {
    #[topic]
    pub asset: Address,
    pub bps: u32,
}

pub const DECIMALS: u32 = 7;
const MAX_SHOCK_BPS: u32 = 9_000;
const DAY_IN_LEDGERS: u32 = 17_280;

#[contract]
pub struct PriceAdapter;

#[contractimpl]
impl PriceAdapter {
    pub fn __constructor(env: Env, admin: Address, max_age: u64) -> Result<(), Error> {
        if max_age == 0 {
            return Err(Error::InvalidMaxAge);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::MaxAge, &max_age);
        Ok(())
    }

    // ----- admin -----

    pub fn set_route(
        env: Env,
        asset: Address,
        oracle: Address,
        symbol: Symbol,
        factor: i128,
    ) -> Result<(), Error> {
        admin(&env).require_auth();
        if factor <= 0 {
            return Err(Error::InvalidFactor);
        }
        let route = Route { oracle: oracle.clone(), symbol: symbol.clone(), factor };
        let key = DataKey::Route(asset.clone());
        env.storage().persistent().set(&key, &route);
        env.storage().persistent().extend_ttl(&key, 30 * DAY_IN_LEDGERS, 120 * DAY_IN_LEDGERS);
        bump(&env);
        RouteSet { asset, oracle, symbol, factor }.publish(&env);
        Ok(())
    }

    /// Demo stress: price shown = Reflector price x (1 - bps / 10,000).
    pub fn set_shock(env: Env, asset: Address, bps: u32) -> Result<(), Error> {
        admin(&env).require_auth();
        if bps > MAX_SHOCK_BPS {
            return Err(Error::ShockTooLarge);
        }
        let key = DataKey::Shock(asset.clone());
        if bps == 0 {
            env.storage().persistent().remove(&key);
        } else {
            env.storage().persistent().set(&key, &bps);
            env.storage().persistent().extend_ttl(&key, 30 * DAY_IN_LEDGERS, 120 * DAY_IN_LEDGERS);
        }
        bump(&env);
        ShockSet { asset, bps }.publish(&env);
        Ok(())
    }

    /// Answer `Other(symbol)` with the price of a token address.
    /// EquitX asks by symbol ("XLM", "BTC"); the alias makes it read the very
    /// same price (and the same demo shock) as Blend reads for that token.
    pub fn set_alias(env: Env, symbol: Symbol, asset: Address) {
        admin(&env).require_auth();
        let key = DataKey::Alias(symbol.clone());
        env.storage().persistent().set(&key, &asset);
        env.storage().persistent().extend_ttl(&key, 30 * DAY_IN_LEDGERS, 120 * DAY_IN_LEDGERS);
        bump(&env);
        AliasSet { symbol, asset }.publish(&env);
    }

    pub fn alias(env: Env, symbol: Symbol) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Alias(symbol))
    }

    pub fn set_max_age(env: Env, max_age: u64) -> Result<(), Error> {
        admin(&env).require_auth();
        if max_age == 0 {
            return Err(Error::InvalidMaxAge);
        }
        env.storage().instance().set(&DataKey::MaxAge, &max_age);
        bump(&env);
        Ok(())
    }

    // ----- views -----

    pub fn route(env: Env, asset: Address) -> Option<Route> {
        env.storage().persistent().get(&DataKey::Route(asset))
    }

    pub fn shock(env: Env, asset: Address) -> u32 {
        env.storage().persistent().get(&DataKey::Shock(asset)).unwrap_or(0)
    }

    pub fn max_age(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::MaxAge).unwrap()
    }

    /// Live Reflector price, before any demo shock.
    pub fn reflector_price(env: Env, asset: Address) -> Option<PriceData> {
        let route: Route = env.storage().persistent().get(&DataKey::Route(asset))?;
        let oracle = ReflectorClient::new(&env, &route.oracle);
        let p = oracle.lastprice(&Asset::Other(route.symbol))?;
        let max_age: u64 = env.storage().instance().get(&DataKey::MaxAge).unwrap();
        let now = env.ledger().timestamp();
        if p.price <= 0 || p.timestamp + max_age < now {
            return None;
        }
        let dec = oracle.decimals();
        let price = p.price.checked_mul(route.factor)? / 10i128.checked_pow(dec)?;
        if price <= 0 {
            return None;
        }
        Some(PriceData { price, timestamp: p.timestamp })
    }

    // ----- SEP-40 -----

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let addr = match asset {
            Asset::Stellar(a) => a,
            Asset::Other(s) => env.storage().persistent().get(&DataKey::Alias(s))?,
        };
        let mut p = Self::reflector_price(env.clone(), addr.clone())?;
        let bps = Self::shock(env, addr) as i128;
        p.price = p.price * (10_000 - bps) / 10_000;
        if p.price <= 0 {
            return None;
        }
        Some(p)
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    pub fn resolution(_env: Env) -> u32 {
        300
    }

    pub fn base(env: Env) -> Asset {
        Asset::Other(Symbol::new(&env, "USD"))
    }
}

fn admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(30 * DAY_IN_LEDGERS, 120 * DAY_IN_LEDGERS);
}


#[cfg(test)]
mod test;
