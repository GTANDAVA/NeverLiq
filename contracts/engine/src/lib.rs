#![no_std]
//! NeverLiq rescue engine.
//!
//! 1. `health(shield)` reads the Shield's Blend position and the pool oracle.
//! 2. `open(shield)`: anyone may open a rescue auction once health < trigger.
//! 3. The rescue fee starts at 0 and rises every ledger (reverse Dutch auction),
//!    up to a cap that is always **below the lending platform's own
//!    liquidation premium** (and below an absolute ceiling).
//! 4. `accept(shield, rescuer, max_fee)`: the first rescuer to accept the
//!    current fee pays part of the debt and receives collateral worth
//!    `debt × (1 + fee)`. Sized to bring health back to the target.
//!    If health is not back above the trigger, everything is reverted.
//!
//! All ratios use 7 decimals (1_0000000 = 1.0 = 100 %), like Blend.

mod external;

use external::{Asset, OracleClient, PoolClient, Reserve, ShieldClient};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    Address, Env,
};

const S7: i128 = 1_0000000;
const S12: i128 = 1_000_000_000_000;
const DAY_IN_LEDGERS: u32 = 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Settings {
    /// Health below which a rescue may start (e.g. 1.10; liquidation is 1.00).
    pub trigger_hf: i128,
    /// Health a rescue aims for (e.g. 1.25).
    pub target_hf: i128,
    /// Fee increase per ledger (e.g. 0.05 % per ledger, ~5 s).
    pub fee_step: i128,
    /// Absolute fee ceiling (e.g. 5 %).
    pub max_fee: i128,
    /// Share of the platform's liquidation premium the fee may reach (e.g. 50 %).
    pub cap_share: i128,
}

/// A position's health, in the pool's base currency (7 decimals).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Health {
    /// Collateral value × collateral factor.
    pub collateral: i128,
    /// Debt value ÷ liability factor.
    pub liability: i128,
    /// collateral ÷ liability. Below 1.0 the platform can liquidate.
    pub hf: i128,
    /// Premium the platform's liquidators can take: Blend v2 uses
    /// (1 − avg c_factor × avg l_factor) ÷ 2.
    pub liq_premium: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    /// Current rescue fee.
    pub fee: i128,
    /// The most the fee can ever reach for this position.
    pub fee_cap: i128,
    /// Debt tokens the rescuer pays.
    pub debt_repaid: i128,
    /// Collateral tokens the rescuer receives.
    pub collateral_out: i128,
    pub hf_before: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Settings,
    /// Ledger at which the auction on this Shield opened.
    Auction(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotAtRisk = 1,
    AuctionOpen = 2,
    NoAuction = 3,
    FeeTooHigh = 4,
    RescueTooSmall = 5,
    NoPrice = 6,
    StillAtRisk = 7,
    BadSettings = 8,
}

#[contractevent]
pub struct AuctionOpened {
    #[topic]
    pub shield: Address,
    pub hf: i128,
}

#[contractevent]
pub struct RescueDone {
    #[topic]
    pub shield: Address,
    #[topic]
    pub rescuer: Address,
    pub fee: i128,
    pub debt_repaid: i128,
    pub collateral_out: i128,
    pub hf_after: i128,
}

#[contractevent]
pub struct AuctionClosed {
    #[topic]
    pub shield: Address,
}

#[contract]
pub struct Engine;

#[contractimpl]
impl Engine {
    pub fn __constructor(env: Env, admin: Address, settings: Settings) -> Result<(), Error> {
        check_settings(&settings)?;
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Settings, &settings);
        Ok(())
    }

    pub fn settings(env: Env) -> Settings {
        settings(&env)
    }

    pub fn set_settings(env: Env, new_settings: Settings) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        check_settings(&new_settings)?;
        env.storage().instance().set(&DataKey::Settings, &new_settings);
        Ok(())
    }

    /// Health of a Shield's position, as the engine sees it.
    pub fn health(env: Env, shield: Address) -> Result<Health, Error> {
        let cfg = ShieldClient::new(&env, &shield).config();
        health(&env, &cfg.pool, &shield)
    }

    /// Ledger at which the rescue auction on `shield` opened, if any.
    pub fn auction(env: Env, shield: Address) -> Option<u32> {
        env.storage().persistent().get(&DataKey::Auction(shield))
    }

    /// Anyone (a keeper bot, a rescuer, the app) can open the auction
    /// once the position is at risk.
    pub fn open(env: Env, shield: Address) -> Result<Health, Error> {
        let s = settings(&env);
        let key = DataKey::Auction(shield.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::AuctionOpen);
        }
        let cfg = ShieldClient::new(&env, &shield).config();
        let h = health(&env, &cfg.pool, &shield)?;
        if h.hf >= s.trigger_hf {
            return Err(Error::NotAtRisk);
        }
        env.storage().persistent().set(&key, &env.ledger().sequence());
        env.storage()
            .persistent()
            .extend_ttl(&key, DAY_IN_LEDGERS, 7 * DAY_IN_LEDGERS);
        AuctionOpened { shield, hf: h.hf }.publish(&env);
        Ok(h)
    }

    /// What a rescuer would pay and receive right now.
    pub fn quote(env: Env, shield: Address) -> Result<Quote, Error> {
        quote(&env, &shield)
    }

    /// Accept the current offer. `max_fee` protects the rescuer if the fee
    /// moved between reading the quote and sending the transaction.
    pub fn accept(env: Env, shield: Address, rescuer: Address, max_fee: i128) -> Result<Quote, Error> {
        rescuer.require_auth();
        let s = settings(&env);
        let q = quote(&env, &shield)?;
        if q.fee > max_fee {
            return Err(Error::FeeTooHigh);
        }
        // The rescuer signs only (shield, rescuer, max_fee): amounts move with
        // every ledger, so the payment goes through an allowance the rescuer
        // gave the engine beforehand (`approve`), capped by the rescuer.
        let sh = ShieldClient::new(&env, &shield);
        let cfg = sh.config();
        TokenClient::new(&env, &cfg.debt).transfer_from(
            &env.current_contract_address(),
            &rescuer,
            &shield,
            &q.debt_repaid,
        );
        sh.rescue(&rescuer, &q.debt_repaid, &q.collateral_out);

        let after = health(&env, &cfg.pool, &shield)?;
        if after.hf < s.trigger_hf {
            return Err(Error::RescueTooSmall);
        }
        env.storage().persistent().remove(&DataKey::Auction(shield.clone()));
        RescueDone {
            shield,
            rescuer,
            fee: q.fee,
            debt_repaid: q.debt_repaid,
            collateral_out: q.collateral_out,
            hf_after: after.hf,
        }
        .publish(&env);
        Ok(q)
    }

    /// Close an auction whose position recovered on its own (price went back up,
    /// owner repaid…).
    pub fn cancel(env: Env, shield: Address) -> Result<(), Error> {
        let key = DataKey::Auction(shield.clone());
        if !env.storage().persistent().has(&key) {
            return Err(Error::NoAuction);
        }
        let cfg = ShieldClient::new(&env, &shield).config();
        if health(&env, &cfg.pool, &shield)?.hf < settings(&env).trigger_hf {
            return Err(Error::StillAtRisk);
        }
        env.storage().persistent().remove(&key);
        AuctionClosed { shield }.publish(&env);
        Ok(())
    }
}

// ----- internals -----

fn settings(env: &Env) -> Settings {
    env.storage()
        .instance()
        .extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
    env.storage().instance().get(&DataKey::Settings).unwrap()
}

fn check_settings(s: &Settings) -> Result<(), Error> {
    let ok = s.trigger_hf > S7
        && s.target_hf > s.trigger_hf
        && s.fee_step > 0
        && s.max_fee > 0
        && s.max_fee < S7
        && s.cap_share > 0
        && s.cap_share <= S7;
    if ok {
        Ok(())
    } else {
        Err(Error::BadSettings)
    }
}

fn pow10(n: u32) -> i128 {
    10i128.pow(n)
}

/// Price of `asset` with 7 decimals.
fn price7(env: &Env, oracle: &OracleClient, asset: &Address) -> Result<i128, Error> {
    let p = oracle
        .lastprice(&Asset::Stellar(asset.clone()))
        .ok_or(Error::NoPrice)?;
    let dec = oracle.decimals();
    let _ = env;
    Ok(p.price * S7 / pow10(dec))
}

/// Value (7 decimals) of `amount` tokens.
fn value(amount: i128, p7: i128, decimals: u32) -> i128 {
    amount * p7 / pow10(decimals)
}

fn health(env: &Env, pool_id: &Address, account: &Address) -> Result<Health, Error> {
    let pool = PoolClient::new(env, pool_id);
    let oracle = OracleClient::new(env, &pool.get_config().oracle);
    let list = pool.get_reserve_list();
    let pos = pool.get_positions(account);

    let (mut raw_c, mut eff_c, mut raw_l, mut eff_l) = (0i128, 0i128, 0i128, 0i128);
    for (idx, b_tokens) in pos.collateral.iter() {
        let r: Reserve = pool.get_reserve(&list.get_unchecked(idx));
        let amount = b_tokens * r.data.b_rate / S12;
        let v = value(amount, price7(env, &oracle, &r.asset)?, r.config.decimals);
        raw_c += v;
        eff_c += v * r.config.c_factor as i128 / S7;
    }
    for (idx, d_tokens) in pos.liabilities.iter() {
        let r: Reserve = pool.get_reserve(&list.get_unchecked(idx));
        let amount = (d_tokens * r.data.d_rate + S12 - 1) / S12;
        let v = value(amount, price7(env, &oracle, &r.asset)?, r.config.decimals);
        raw_l += v;
        eff_l += v * S7 / r.config.l_factor as i128;
    }

    let hf = if eff_l == 0 { i128::MAX } else { eff_c * S7 / eff_l };
    let liq_premium = if raw_c > 0 && eff_l > 0 {
        let avg_cf = eff_c * S7 / raw_c;
        let avg_lf = raw_l * S7 / eff_l;
        (S7 - avg_cf * avg_lf / S7) / 2
    } else {
        0
    };
    Ok(Health {
        collateral: eff_c,
        liability: eff_l,
        hf,
        liq_premium,
    })
}

fn quote(env: &Env, shield: &Address) -> Result<Quote, Error> {
    let s = settings(env);
    let start: u32 = env
        .storage()
        .persistent()
        .get(&DataKey::Auction(shield.clone()))
        .ok_or(Error::NoAuction)?;
    let cfg = ShieldClient::new(env, shield).config();
    let h = health(env, &cfg.pool, shield)?;
    if h.hf >= s.trigger_hf {
        return Err(Error::NotAtRisk);
    }

    // Fee: rises from 0 by `fee_step` per ledger, capped.
    let fee_cap = core::cmp::min(s.max_fee, h.liq_premium * s.cap_share / S7);
    let elapsed = (env.ledger().sequence() - start) as i128;
    let fee = core::cmp::min(fee_cap, s.fee_step * elapsed);

    // Size: repay R (value) of debt and take R × (1 + fee) of collateral so that
    //   (C − R(1+fee)·cf) ÷ (L − R÷lf) = target
    //   R = (target·L − C) ÷ (target÷lf − (1+fee)·cf)
    let pool = PoolClient::new(env, &cfg.pool);
    let oracle = OracleClient::new(env, &pool.get_config().oracle);
    let rc = pool.get_reserve(&cfg.collateral);
    let rd = pool.get_reserve(&cfg.debt);
    let pc = price7(env, &oracle, &cfg.collateral)?;
    let pd = price7(env, &oracle, &cfg.debt)?;
    let cf = rc.config.c_factor as i128;
    let lf = rd.config.l_factor as i128;

    let num = s.target_hf * h.liability / S7 - h.collateral;
    let den = s.target_hf * S7 / lf - (S7 + fee) * cf / S7;
    if num <= 0 || den <= 0 {
        return Err(Error::NotAtRisk);
    }
    let mut r_value = num * S7 / den + 1;

    // Never repay more than the whole debt.
    let d_tokens = pool
        .get_positions(shield)
        .liabilities
        .get(rd.config.index)
        .unwrap_or(0);
    let debt_amount = (d_tokens * rd.data.d_rate + S12 - 1) / S12;
    let debt_value = value(debt_amount, pd, rd.config.decimals);
    if r_value > debt_value {
        r_value = debt_value;
    }

    let dd = pow10(rd.config.decimals);
    let debt_repaid = (r_value * dd + pd - 1) / pd;
    let collateral_out =
        debt_repaid * pd * (S7 + fee) * pow10(rc.config.decimals) / (dd * S7 * pc);

    Ok(Quote {
        fee,
        fee_cap,
        debt_repaid,
        collateral_out,
        hf_before: h.hf,
    })
}

#[cfg(test)]
mod test;
