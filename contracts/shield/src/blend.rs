//! Blend adapter: the few Blend v2 pool calls the Shield account needs.
//!
//! Types mirror the Blend v2 pool interface (same names, same fields), so they
//! encode exactly like Blend's own.

use soroban_sdk::{contractclient, contracttype, Address, Env, Map, Vec};

/// Blend v2 request types (`Request.request_type`).
pub const SUPPLY_COLLATERAL: u32 = 2;
pub const WITHDRAW_COLLATERAL: u32 = 3;
pub const BORROW: u32 = 4;
pub const REPAY: u32 = 5;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    pub address: Address,
    pub amount: i128,
    pub request_type: u32,
}

/// Positions of one account in a Blend pool, by reserve index.
/// Amounts are Blend b-tokens (collateral, supply) and d-tokens (liabilities).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Positions {
    pub collateral: Map<u32, i128>,
    pub liabilities: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[allow(dead_code)]
#[contractclient(name = "BlendPoolClient")]
pub trait BlendPool {
    /// `from` takes the position, `spender` pays through an allowance given to
    /// the pool, `to` receives what the pool sends out.
    fn submit_with_allowance(
        env: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions;

    fn get_positions(env: Env, address: Address) -> Positions;
}
