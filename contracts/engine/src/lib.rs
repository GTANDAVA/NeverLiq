#![no_std]
//! NeverLiq rescue engine.
//!
//! 1. `health(shield)` reads the Shield's position: a Blend position (pool
//!    oracle) or an EquitX CDP (EquitX's own prices and minimum ratio).
//! 2. `open(shield)`: anyone may open a rescue auction once health < trigger.
//! 3. The rescue fee starts at 0 and rises every ledger (reverse Dutch auction),
//!    up to a cap that is always **below the lending platform's own
//!    liquidation premium** (and below an absolute ceiling).
//! 4. `accept(shield, rescuer, max_fee)`: the first rescuer to accept the
//!    current fee pays part of the debt and receives collateral worth
//!    `debt × (1 + fee)`. Sized to bring health back to the target.
//!    If health is not back above the trigger, everything is reverted.
//! 5. NeverLiq's revenue: on a successful rescue only, `PROTOCOL_FEE` (0.25 % of
//!    the debt repaid) goes to the treasury, in collateral. The cap covers both
//!    fees together, so the borrower's total cost stays under it.
//!
//! All ratios use 7 decimals (1_0000000 = 1.0 = 100 %), like Blend.

mod external;

use external::{Asset, Config, OracleClient, PoolClient, Reserve, ShieldClient, XAssetClient};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    Address, Env,
};

const S7: i128 = 1_0000000;
const S12: i128 = 1_000_000_000_000;
/// NeverLiq's fee on the debt repaid by a rescue: 0.25 %. A constant, so nobody
/// (the admin included) can raise it on a deployed engine.
pub const PROTOCOL_FEE: i128 = 0_0025000;
const DAY_IN_LEDGERS: u32 = 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Settings {
    /// Health below which a rescue may start (e.g. 1.10; liquidation is 1.00).
    pub trigger_hf: i128,
    /// Health a rescue aims for (e.g. 1.25).
    pub target_hf: i128,
    /// Fee increase per ledger (e.g. 0.10 % per ledger, ~5 s).
    pub fee_step: i128,
    /// Absolute ceiling on what a rescue costs, NeverLiq's fee included (e.g. 5 %).
    pub max_fee: i128,
    /// Share of the platform's liquidation premium that cost may reach (e.g. 50 %).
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
    /// Current rescue fee, for the rescuer.
    pub fee: i128,
    /// The most the rescuer's fee can ever reach for this position.
    pub fee_cap: i128,
    /// NeverLiq's fee, on top of `fee`.
    pub protocol_fee: i128,
    /// Debt tokens the rescuer pays.
    pub debt_repaid: i128,
    /// Collateral tokens the rescuer receives.
    pub collateral_out: i128,
    /// Collateral tokens the treasury receives.
    pub protocol_out: i128,
    pub hf_before: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Settings,
    Treasury,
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
    /// Collateral really received by the treasury.
    pub protocol_out: i128,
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
    pub fn __constructor(env: Env, admin: Address, settings: Settings, treasury: Address) -> Result<(), Error> {
        check_settings(&settings)?;
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Settings, &settings);
        env.storage().instance().set(&DataKey::Treasury, &treasury);
        Ok(())
    }

    /// Where the protocol fee goes (set once, at deployment).
    pub fn treasury(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Treasury).unwrap()
    }

    pub fn protocol_fee(_env: Env) -> i128 {
        PROTOCOL_FEE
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
        health(&env, &shield)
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
        let h = health(&env, &shield)?;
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
        // The Shield pays one recipient, so the collateral comes here first and is
        // split at once: the engine keeps nothing.
        let me = env.current_contract_address();
        let total = q.collateral_out + q.protocol_out;
        sh.rescue(&me, &q.debt_repaid, &total);
        let coll = TokenClient::new(&env, &cfg.collateral);
        // A treasury that cannot receive must never block a rescue: its part then
        // goes to the rescuer.
        let paid = q.protocol_out > 0
            && matches!(coll.try_transfer(&me, &Self::treasury(env.clone()), &q.protocol_out), Ok(Ok(())));
        let protocol_out = if paid { q.protocol_out } else { 0 };
        coll.transfer(&me, &rescuer, &(total - protocol_out));
        // Debt tokens the protocol did not need go back to the rescuer.
        let debt = TokenClient::new(&env, &cfg.debt);
        let unused = debt.balance(&me);
        if unused > 0 {
            debt.transfer(&me, &rescuer, &unused);
        }

        let after = health(&env, &shield)?;
        if after.hf < s.trigger_hf {
            return Err(Error::RescueTooSmall);
        }
        env.storage().persistent().remove(&DataKey::Auction(shield.clone()));
        RescueDone {
            shield,
            rescuer,
            fee: q.fee,
            debt_repaid: q.debt_repaid,
            collateral_out: total - protocol_out,
            protocol_out,
            hf_after: after.hf,
        }
        .publish(&env);
        Ok(Quote { collateral_out: total - protocol_out, protocol_out, ..q })
    }

    /// Close an auction whose position recovered on its own (price went back up,
    /// owner repaid…).
    pub fn cancel(env: Env, shield: Address) -> Result<(), Error> {
        let key = DataKey::Auction(shield.clone());
        if !env.storage().persistent().has(&key) {
            return Err(Error::NoAuction);
        }
        if health(&env, &shield)?.hf < settings(&env).trigger_hf {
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

fn blend_health(env: &Env, pool_id: &Address, account: &Address) -> Result<Health, Error> {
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
    let h = health(env, shield)?;
    if h.hf >= s.trigger_hf {
        return Err(Error::NotAtRisk);
    }

    // What the borrower can pay in all, then the rescuer's part of it. Under a very
    // low cap NeverLiq takes less, so rescuers always keep at least half.
    let cost_cap = core::cmp::min(s.max_fee, h.liq_premium * s.cap_share / S7);
    let protocol_fee = core::cmp::min(PROTOCOL_FEE, cost_cap / 2);
    let fee_cap = cost_cap - protocol_fee;
    // Fee: rises from 0 by `fee_step` per ledger, capped.
    let elapsed = (env.ledger().sequence() - start) as i128;
    let fee = core::cmp::min(fee_cap, s.fee_step * elapsed);

    // Size: repay R (value) of debt and take R × (1 + cost) of collateral
    // (cost = rescuer's fee + NeverLiq's fee) so that
    //   (C − R(1+cost)·cf) ÷ (L − R÷lf) = target
    //   R = (target·L − C) ÷ (target÷lf − (1+cost)·cf)
    let Params { pc, pd, cf, lf, c_dec, d_dec, debt_amount } = params(env, shield, &cfg)?;

    let num = s.target_hf * h.liability / S7 - h.collateral;
    let den = s.target_hf * S7 / lf - (S7 + fee + protocol_fee) * cf / S7;
    if num <= 0 || den <= 0 {
        return Err(Error::NotAtRisk);
    }
    let mut r_value = num * S7 / den + 1;

    // Never repay more than the whole debt.
    let debt_value = value(debt_amount, pd, d_dec);
    if r_value > debt_value {
        r_value = debt_value;
    }

    let dd = pow10(d_dec);
    let debt_repaid = core::cmp::min((r_value * dd + pd - 1) / pd, debt_amount);
    let out = |rate: i128| debt_repaid * pd * rate * pow10(c_dec) / (dd * S7 * pc);
    let collateral_out = out(S7 + fee);
    let protocol_out = out(protocol_fee);

    Ok(Quote {
        fee,
        fee_cap,
        protocol_fee,
        debt_repaid,
        collateral_out,
        protocol_out,
        hf_before: h.hf,
    })
}

// ----- protocols -----

/// Shield kinds (`kind()` on the Shield; Shields without it are Blend).
const KIND_BLEND: u32 = 0;
const KIND_EQUITX: u32 = 1;

fn kind(env: &Env, shield: &Address) -> u32 {
    match ShieldClient::new(env, shield).try_kind() {
        Ok(Ok(k)) => k,
        _ => KIND_BLEND,
    }
}

/// Health of any Shield, whatever the lending protocol behind it.
fn health(env: &Env, shield: &Address) -> Result<Health, Error> {
    let cfg = ShieldClient::new(env, shield).config();
    match kind(env, shield) {
        KIND_EQUITX => cdp_health(env, &cfg.pool, shield),
        _ => blend_health(env, &cfg.pool, shield),
    }
}

/// What a rescue needs to size itself: prices (7 decimals), factors,
/// token decimals and the current debt in tokens.
struct Params {
    pc: i128,
    pd: i128,
    cf: i128,
    lf: i128,
    c_dec: u32,
    d_dec: u32,
    debt_amount: i128,
}

fn params(env: &Env, shield: &Address, cfg: &Config) -> Result<Params, Error> {
    if kind(env, shield) == KIND_EQUITX {
        let x = XAssetClient::new(env, &cfg.pool);
        let cdp = x.cdp(shield);
        return Ok(Params {
            pc: cdp_price(&x, true)?,
            pd: cdp_price(&x, false)?,
            cf: cdp_cf(&x),
            lf: S7,
            c_dec: TokenClient::new(env, &cfg.collateral).decimals(),
            d_dec: TokenClient::new(env, &cfg.debt).decimals(),
            debt_amount: cdp.asset_lent,
        });
    }
    let pool = PoolClient::new(env, &cfg.pool);
    let oracle = OracleClient::new(env, &pool.get_config().oracle);
    let rc = pool.get_reserve(&cfg.collateral);
    let rd = pool.get_reserve(&cfg.debt);
    let d_tokens = pool.get_positions(shield).liabilities.get(rd.config.index).unwrap_or(0);
    Ok(Params {
        pc: price7(env, &oracle, &cfg.collateral)?,
        pd: price7(env, &oracle, &cfg.debt)?,
        cf: rc.config.c_factor as i128,
        lf: rd.config.l_factor as i128,
        c_dec: rc.config.decimals,
        d_dec: rd.config.decimals,
        debt_amount: (d_tokens * rd.data.d_rate + S12 - 1) / S12,
    })
}

/// EquitX: a CDP can be frozen and liquidated under its minimum ratio (MCR,
/// e.g. 110 %). Seen like Blend: collateral factor = 1 ÷ MCR, liability
/// factor = 1, so health 1.0 = ratio at the MCR.
fn cdp_cf(x: &XAssetClient) -> i128 {
    S7 * 10_000 / x.minimum_collateralization_ratio() as i128
}

/// XLM (`collateral = true`) or xAsset price, as EquitX itself reads it.
fn cdp_price(x: &XAssetClient, collateral: bool) -> Result<i128, Error> {
    let (p, dec) = if collateral {
        (x.try_lastprice_xlm(), x.try_decimals_xlm_feed())
    } else {
        (x.try_lastprice_asset(), x.try_decimals_asset_feed())
    };
    match (p, dec) {
        (Ok(Ok(p)), Ok(Ok(dec))) if p.price > 0 => Ok(p.price * S7 / pow10(dec)),
        _ => Err(Error::NoPrice),
    }
}

fn cdp_health(env: &Env, xasset: &Address, shield: &Address) -> Result<Health, Error> {
    let x = XAssetClient::new(env, xasset);
    let cdp = x.cdp(shield);
    let mcr = x.minimum_collateralization_ratio() as i128;
    // XLM always has 7 decimals; the xAsset tells its own.
    let raw_c = value(cdp.xlm_deposited, cdp_price(&x, true)?, 7);
    let raw_l = value(cdp.asset_lent, cdp_price(&x, false)?, TokenClient::new(env, xasset).decimals());
    let eff_c = raw_c * cdp_cf(&x) / S7;
    let hf = if raw_l == 0 { i128::MAX } else { eff_c * S7 / raw_l };
    // On liquidation the stability pool takes all the XLM: the borrower loses
    // what is above the debt, about MCR − 100 % of the debt (10 % at 110 %).
    let liq_premium = (mcr - 10_000) * S7 / 10_000;
    Ok(Health {
        collateral: eff_c,
        liability: raw_l,
        hf,
        liq_premium,
    })
}

#[cfg(test)]
mod test;

#[cfg(test)]
mod test_equitx;
