#![no_std]
//! NeverLiq Rescue Vault.
//!
//! Depositors pool USDC. The vault uses it only to rescue positions through
//! the NeverLiq engine, and earns the rescue fees. It is the bidder that is
//! always there: it accepts an auction once the fee reaches the vault's own
//! minimum, so outside rescuers can still win earlier with a lower fee.
//!
//! - `deposit` / `withdraw`: shares, priced on the vault's total value
//!   (USDC + collateral received from rescues, valued with the oracle).
//!   Withdrawals are paid in kind, pro rata (USDC and collateral).
//! - `rescue(shield)`: anyone (a keeper bot) can trigger it; the vault's risk
//!   limits decide whether it goes ahead.
//!
//! Ratios use 7 decimals (1_0000000 = 100 %).

mod external;

use external::{Asset, EngineClient, OracleClient, Quote, ShieldClient};
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractevent, contractimpl, contracttype,
    token::TokenClient,
    vec, Address, Env, IntoVal, Symbol, Vec,
};

const S7: i128 = 1_0000000;
const DAY_IN_LEDGERS: u32 = 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Limits {
    /// The vault only rescues once the auction fee reaches this (e.g. 1 %).
    pub min_fee: i128,
    /// Max share of the vault's USDC used in one rescue (e.g. 25 %).
    pub max_share: i128,
    /// Only rescue positions whose health is still at least this (e.g. 1.00):
    /// no catching falling knives.
    pub min_hf: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Engine,
    Usdc,
    Oracle,
    Limits,
    TotalShares,
    /// Collateral tokens the vault holds after rescues.
    Held,
    Shares(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    NotEnoughShares = 2,
    WrongShield = 3,
    FeeBelowVaultMin = 4,
    TooRisky = 5,
    TooLarge = 6,
    NoPrice = 7,
    BadLimits = 8,
}

#[contractevent]
pub struct Deposited {
    #[topic]
    pub from: Address,
    pub amount: i128,
    pub shares: i128,
}

#[contractevent]
pub struct Withdrawn {
    #[topic]
    pub to: Address,
    pub shares: i128,
}

#[contractevent]
pub struct VaultRescue {
    #[topic]
    pub shield: Address,
    pub fee: i128,
    pub debt_repaid: i128,
    pub collateral_out: i128,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    pub fn __constructor(
        env: Env,
        admin: Address,
        engine: Address,
        usdc: Address,
        oracle: Address,
        limits: Limits,
    ) -> Result<(), Error> {
        check_limits(&limits)?;
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Engine, &engine);
        s.set(&DataKey::Usdc, &usdc);
        s.set(&DataKey::Oracle, &oracle);
        s.set(&DataKey::Limits, &limits);
        s.set(&DataKey::TotalShares, &0i128);
        s.set(&DataKey::Held, &Vec::<Address>::new(&env));
        Ok(())
    }

    // ----- read -----

    pub fn limits(env: Env) -> Limits {
        get(&env, &DataKey::Limits)
    }

    pub fn total_shares(env: Env) -> i128 {
        get(&env, &DataKey::TotalShares)
    }

    pub fn shares_of(env: Env, user: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Shares(user))
            .unwrap_or(0)
    }

    /// Total value in USDC units (USDC + collateral at oracle prices).
    pub fn total_value(env: Env) -> Result<i128, Error> {
        total_value(&env)
    }

    // ----- depositors -----

    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<i128, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        from.require_auth();
        let value_before = total_value(&env)?;
        let total: i128 = get(&env, &DataKey::TotalShares);
        let usdc: Address = get(&env, &DataKey::Usdc);
        TokenClient::new(&env, &usdc).transfer(&from, &env.current_contract_address(), &amount);

        let shares = if total == 0 || value_before == 0 {
            amount
        } else {
            amount * total / value_before
        };
        if shares <= 0 {
            return Err(Error::InvalidAmount);
        }
        add_shares(&env, &from, shares);
        env.storage()
            .instance()
            .set(&DataKey::TotalShares, &(total + shares));
        Deposited { from, amount, shares }.publish(&env);
        Ok(shares)
    }

    /// Burn `shares` and receive the same share of every asset the vault holds.
    pub fn withdraw(env: Env, to: Address, shares: i128) -> Result<(), Error> {
        if shares <= 0 {
            return Err(Error::InvalidAmount);
        }
        to.require_auth();
        let mine = Self::shares_of(env.clone(), to.clone());
        if shares > mine {
            return Err(Error::NotEnoughShares);
        }
        let total: i128 = get(&env, &DataKey::TotalShares);
        let me = env.current_contract_address();
        for token in assets(&env).iter() {
            let client = TokenClient::new(&env, &token);
            let out = client.balance(&me) * shares / total;
            if out > 0 {
                client.transfer(&me, &to, &out);
            }
        }
        set_shares(&env, &to, mine - shares);
        env.storage()
            .instance()
            .set(&DataKey::TotalShares, &(total - shares));
        Withdrawn { to, shares }.publish(&env);
        Ok(())
    }

    // ----- rescues -----

    /// Rescue `shield` with the vault's USDC, if the vault's limits allow it.
    /// Anyone can call this (keeper bot); no one can make the vault break its limits.
    pub fn rescue(env: Env, shield: Address) -> Result<Quote, Error> {
        let me = env.current_contract_address();
        let usdc: Address = get(&env, &DataKey::Usdc);
        let engine: Address = get(&env, &DataKey::Engine);
        let limits: Limits = get(&env, &DataKey::Limits);

        let cfg = ShieldClient::new(&env, &shield).config();
        if cfg.debt != usdc || cfg.engine != engine {
            return Err(Error::WrongShield);
        }
        let eng = EngineClient::new(&env, &engine);
        let q = eng.quote(&shield);
        if q.fee < limits.min_fee {
            return Err(Error::FeeBelowVaultMin);
        }
        if q.hf_before < limits.min_hf {
            return Err(Error::TooRisky);
        }
        let cash = TokenClient::new(&env, &usdc).balance(&me);
        if q.debt_repaid > cash * limits.max_share / S7 {
            return Err(Error::TooLarge);
        }

        // The engine calls the Shield, which asks for the vault's signature
        // (as rescuer) and pulls the vault's USDC: authorize exactly that.
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: shield.clone(),
                    fn_name: Symbol::new(&env, "rescue"),
                    args: (me.clone(), q.debt_repaid, q.collateral_out).into_val(&env),
                },
                sub_invocations: vec![
                    &env,
                    InvokerContractAuthEntry::Contract(SubContractInvocation {
                        context: ContractContext {
                            contract: usdc.clone(),
                            fn_name: Symbol::new(&env, "transfer"),
                            args: (me.clone(), shield.clone(), q.debt_repaid).into_val(&env),
                        },
                        sub_invocations: vec![&env],
                    }),
                ],
            }),
        ]);
        let done = eng.accept(&shield, &me, &q.fee);

        remember_collateral(&env, &cfg.collateral);
        VaultRescue {
            shield,
            fee: done.fee,
            debt_repaid: done.debt_repaid,
            collateral_out: done.collateral_out,
        }
        .publish(&env);
        Ok(done)
    }

    // ----- admin -----

    pub fn set_limits(env: Env, limits: Limits) -> Result<(), Error> {
        let admin: Address = get(&env, &DataKey::Admin);
        admin.require_auth();
        check_limits(&limits)?;
        env.storage().instance().set(&DataKey::Limits, &limits);
        Ok(())
    }
}

// ----- internals -----

fn get<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey) -> V {
    env.storage()
        .instance()
        .extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
    env.storage().instance().get(key).unwrap()
}

fn check_limits(l: &Limits) -> Result<(), Error> {
    if l.min_fee >= 0 && l.max_share > 0 && l.max_share <= S7 && l.min_hf > 0 {
        Ok(())
    } else {
        Err(Error::BadLimits)
    }
}

/// USDC first, then every collateral token received from rescues.
fn assets(env: &Env) -> Vec<Address> {
    let mut list = vec![env, get::<Address>(env, &DataKey::Usdc)];
    list.append(&get::<Vec<Address>>(env, &DataKey::Held));
    list
}

fn remember_collateral(env: &Env, token: &Address) {
    let mut held: Vec<Address> = get(env, &DataKey::Held);
    if !held.contains(token) {
        held.push_back(token.clone());
        env.storage().instance().set(&DataKey::Held, &held);
    }
}

fn price(oracle: &OracleClient, token: &Address) -> Result<i128, Error> {
    oracle
        .lastprice(&Asset::Stellar(token.clone()))
        .map(|p| p.price)
        .ok_or(Error::NoPrice)
}

fn total_value(env: &Env) -> Result<i128, Error> {
    let me = env.current_contract_address();
    let usdc: Address = get(env, &DataKey::Usdc);
    let usdc_client = TokenClient::new(env, &usdc);
    let mut total = usdc_client.balance(&me);

    let held: Vec<Address> = get(env, &DataKey::Held);
    if held.is_empty() {
        return Ok(total);
    }
    let oracle = OracleClient::new(env, &get::<Address>(env, &DataKey::Oracle));
    let p_usdc = price(&oracle, &usdc)?;
    let usdc_dec = 10i128.pow(usdc_client.decimals());
    for token in held.iter() {
        let client = TokenClient::new(env, &token);
        let bal = client.balance(&me);
        if bal == 0 {
            continue;
        }
        let p = price(&oracle, &token)?;
        let dec = 10i128.pow(client.decimals());
        total += bal * p * usdc_dec / (p_usdc * dec);
    }
    Ok(total)
}

fn add_shares(env: &Env, user: &Address, shares: i128) {
    let current: i128 = env
        .storage()
        .persistent()
        .get(&DataKey::Shares(user.clone()))
        .unwrap_or(0);
    set_shares(env, user, current + shares);
}

fn set_shares(env: &Env, user: &Address, shares: i128) {
    let key = DataKey::Shares(user.clone());
    if shares == 0 {
        env.storage().persistent().remove(&key);
    } else {
        env.storage().persistent().set(&key, &shares);
        env.storage()
            .persistent()
            .extend_ttl(&key, 30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
    }
}

#[cfg(test)]
mod test;
