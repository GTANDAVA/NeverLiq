#![no_std]
//! NeverLiq Shield account.
//!
//! One Shield account = one borrower's position on one Blend pool.
//! Blend only lets the position owner touch a position (`from.require_auth()`),
//! so the position is opened in the name of this contract. Two parties can act:
//!
//! - the **owner** (the borrower): full control (deposit, borrow, repay, withdraw);
//! - the **engine** (NeverLiq rescue engine): one narrow right, `rescue`.
//!
//! A rescue = a rescuer pays part of the debt, and takes back collateral in
//! exchange, in one transaction. Blend itself refuses any withdrawal that would
//! leave the position below its liquidation line.

mod blend;

use blend::{BlendPoolClient, Positions, Request, BORROW, REPAY, SUPPLY_COLLATERAL, WITHDRAW_COLLATERAL};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient, vec,
    Address, Env, Vec,
};

pub use blend::Positions as BlendPositions;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// The borrower.
    pub owner: Address,
    /// The NeverLiq rescue engine, the only one allowed to call `rescue`.
    pub engine: Address,
    /// The Blend pool holding the position.
    pub pool: Address,
    /// Token deposited as collateral (e.g. XLM, CETES).
    pub collateral: Address,
    /// Token borrowed (e.g. USDC).
    pub debt: Address,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    NotFunded = 2,
}

#[contractevent]
pub struct Rescued {
    #[topic]
    pub rescuer: Address,
    pub debt_repaid: i128,
    pub collateral_out: i128,
}

#[contractevent]
pub struct EngineChanged {
    pub engine: Address,
}

const DAY_IN_LEDGERS: u32 = 17_280;
/// The allowance given to the pool only has to last for the current call.
const ALLOWANCE_LEDGERS: u32 = 100;

#[contract]
pub struct Shield;

#[contractimpl]
impl Shield {
    pub fn __constructor(
        env: Env,
        owner: Address,
        engine: Address,
        pool: Address,
        collateral: Address,
        debt: Address,
    ) {
        let config = Config {
            owner,
            engine,
            pool,
            collateral,
            debt,
        };
        env.storage().instance().set(&DataKey::Config, &config);
    }

    // ----- read -----

    pub fn config(env: Env) -> Config {
        load(&env)
    }

    /// Which protocol this Shield holds a position on, for the engine:
    /// 0 = Blend (the EquitX Shield answers 1).
    pub fn kind(_env: Env) -> u32 {
        0
    }

    /// The position on Blend (b-tokens / d-tokens by reserve index).
    pub fn positions(env: Env) -> Positions {
        let cfg = load(&env);
        BlendPoolClient::new(&env, &cfg.pool).get_positions(&env.current_contract_address())
    }

    // ----- owner -----

    /// Put collateral into the Blend position.
    pub fn deposit_collateral(env: Env, amount: i128) -> Result<Positions, Error> {
        positive(amount)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let me = env.current_contract_address();
        TokenClient::new(&env, &cfg.collateral).transfer(&cfg.owner, &me, &amount);
        let req = vec![&env, request(&cfg.collateral, amount, SUPPLY_COLLATERAL)];
        Ok(submit(&env, &cfg, &cfg.collateral, amount, &me, req))
    }

    /// Take collateral back to the owner.
    pub fn withdraw_collateral(env: Env, amount: i128) -> Result<Positions, Error> {
        positive(amount)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let req = vec![&env, request(&cfg.collateral, amount, WITHDRAW_COLLATERAL)];
        Ok(submit(&env, &cfg, &cfg.collateral, 0, &cfg.owner, req))
    }

    /// Borrow; the borrowed tokens go straight to the owner.
    pub fn borrow(env: Env, amount: i128) -> Result<Positions, Error> {
        positive(amount)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let req = vec![&env, request(&cfg.debt, amount, BORROW)];
        Ok(submit(&env, &cfg, &cfg.debt, 0, &cfg.owner, req))
    }

    /// Repay with the owner's tokens. Anything not needed goes back to the owner.
    pub fn repay(env: Env, amount: i128) -> Result<Positions, Error> {
        positive(amount)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let me = env.current_contract_address();
        TokenClient::new(&env, &cfg.debt).transfer(&cfg.owner, &me, &amount);
        let req = vec![&env, request(&cfg.debt, amount, REPAY)];
        let positions = submit(&env, &cfg, &cfg.debt, amount, &me, req);
        refund(&env, &cfg.debt, &cfg.owner);
        Ok(positions)
    }

    /// Owner chooses which engine may rescue this position.
    pub fn set_engine(env: Env, engine: Address) {
        let mut cfg = load(&env);
        cfg.owner.require_auth();
        cfg.engine = engine.clone();
        save(&env, &cfg);
        EngineChanged { engine }.publish(&env);
    }

    // ----- engine -----

    /// Rescue: `debt_repaid` of the debt is repaid and `rescuer` receives
    /// `collateral_out` of collateral, in one transaction.
    ///
    /// Only the engine may call it. The engine has already moved the rescuer's
    /// `debt_repaid` onto this Shield and decided the amounts (fee cap, target
    /// health). Blend rejects the whole call if the withdrawal would push the
    /// position under its liquidation line.
    pub fn rescue(
        env: Env,
        rescuer: Address,
        debt_repaid: i128,
        collateral_out: i128,
    ) -> Result<Positions, Error> {
        positive(debt_repaid)?;
        positive(collateral_out)?;
        let cfg = load(&env);
        cfg.engine.require_auth();
        let me = env.current_contract_address();
        if TokenClient::new(&env, &cfg.debt).balance(&me) < debt_repaid {
            return Err(Error::NotFunded);
        }
        let req = vec![
            &env,
            request(&cfg.debt, debt_repaid, REPAY),
            request(&cfg.collateral, collateral_out, WITHDRAW_COLLATERAL),
        ];
        let positions = submit(&env, &cfg, &cfg.debt, debt_repaid, &rescuer, req);
        refund(&env, &cfg.debt, &rescuer);
        Rescued {
            rescuer,
            debt_repaid,
            collateral_out,
        }
        .publish(&env);
        Ok(positions)
    }
}

// ----- helpers -----

fn load(env: &Env) -> Config {
    env.storage()
        .instance()
        .extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn save(env: &Env, cfg: &Config) {
    env.storage().instance().set(&DataKey::Config, cfg);
}

fn positive(amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        Err(Error::InvalidAmount)
    } else {
        Ok(())
    }
}

fn request(asset: &Address, amount: i128, request_type: u32) -> Request {
    Request {
        address: asset.clone(),
        amount,
        request_type,
    }
}

/// Send `requests` to Blend for this Shield account. If tokens must go into
/// the pool, the Shield first allows the pool to pull exactly `pay` of `pay_token`.
fn submit(
    env: &Env,
    cfg: &Config,
    pay_token: &Address,
    pay: i128,
    to: &Address,
    requests: Vec<Request>,
) -> Positions {
    let me = env.current_contract_address();
    if pay > 0 {
        let expiry = env.ledger().sequence() + ALLOWANCE_LEDGERS;
        TokenClient::new(env, pay_token).approve(&me, &cfg.pool, &pay, &expiry);
    }
    let positions =
        BlendPoolClient::new(env, &cfg.pool).submit_with_allowance(&me, &me, to, &requests);
    if pay > 0 {
        // Close any allowance the pool did not use.
        TokenClient::new(env, pay_token).approve(&me, &cfg.pool, &0, &env.ledger().sequence());
    }
    positions
}

/// Send back any `token` left on the Shield (e.g. a repayment larger than the debt).
fn refund(env: &Env, token: &Address, to: &Address) {
    let me = env.current_contract_address();
    let client = TokenClient::new(env, token);
    let left = client.balance(&me);
    if left > 0 {
        client.transfer(&me, to, &left);
    }
}

#[cfg(test)]
mod test;
