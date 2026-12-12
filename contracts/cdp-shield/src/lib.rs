#![no_std]
//! NeverLiq Shield account for EquitX (collateralized debt positions).
//!
//! Same idea as the Blend Shield: the borrower's EquitX position (CDP) is
//! opened in the name of this contract, so two parties can act on it:
//!
//! - the **owner** (the borrower): open, add or withdraw XLM, borrow, repay;
//! - the **engine** (NeverLiq rescue engine): one narrow right, `rescue`.
//!
//! On EquitX, a CDP under its minimum collateral ratio (110 %) can be frozen
//! by anyone and liquidated by the stability pool, which takes **all** its
//! XLM. A NeverLiq rescue repays part of the xAsset debt first and gives the
//! rescuer XLM worth `debt × (1 + fee)`, so the CDP stays open and healthy.
//! EquitX itself refuses any withdrawal that would leave the CDP under 110 %.

mod equitx;

pub use equitx::{CDPContract, CDPStatus};
use equitx::XAssetClient;
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractevent, contractimpl, contracttype,
    token::TokenClient,
    vec, Address, Env, IntoVal, Symbol,
};

/// Same layout as the Blend Shield's config, so the engine reads both alike.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// The borrower.
    pub owner: Address,
    /// The NeverLiq rescue engine, the only one allowed to call `rescue`.
    pub engine: Address,
    /// The EquitX xAsset contract holding the CDP (e.g. xBTC).
    pub pool: Address,
    /// Collateral token: XLM.
    pub collateral: Address,
    /// Debt token: the xAsset itself (the same address as `pool`).
    pub debt: Address,
}

/// `kind()` of this Shield: the engine reads an EquitX CDP.
pub const KIND_EQUITX: u32 = 1;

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

#[contract]
pub struct CdpShield;

#[contractimpl]
impl CdpShield {
    pub fn __constructor(env: Env, owner: Address, engine: Address, xasset: Address, xlm: Address) {
        let config = Config {
            owner,
            engine,
            pool: xasset.clone(),
            collateral: xlm,
            debt: xasset,
        };
        env.storage().instance().set(&DataKey::Config, &config);
    }

    // ----- read -----

    pub fn config(env: Env) -> Config {
        load(&env)
    }

    pub fn kind(_env: Env) -> u32 {
        KIND_EQUITX
    }

    /// The CDP on EquitX (XLM deposited, xAsset lent, ratio, status).
    pub fn cdp(env: Env) -> CDPContract {
        let cfg = load(&env);
        XAssetClient::new(&env, &cfg.pool).cdp(&env.current_contract_address())
    }

    // ----- owner -----

    /// Open the CDP: `collateral` XLM in, `debt` xAsset minted to the owner.
    pub fn open(env: Env, collateral: i128, debt: i128) -> Result<CDPContract, Error> {
        positive(collateral)?;
        positive(debt)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let me = env.current_contract_address();
        TokenClient::new(&env, &cfg.collateral).transfer(&cfg.owner, &me, &collateral);
        allow_xlm_pull(&env, &cfg, collateral);
        XAssetClient::new(&env, &cfg.pool).open_cdp(&me, &collateral, &debt);
        TokenClient::new(&env, &cfg.debt).transfer(&me, &cfg.owner, &debt);
        Ok(Self::cdp(env))
    }

    pub fn add_collateral(env: Env, amount: i128) -> Result<CDPContract, Error> {
        positive(amount)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let me = env.current_contract_address();
        TokenClient::new(&env, &cfg.collateral).transfer(&cfg.owner, &me, &amount);
        allow_xlm_pull(&env, &cfg, amount);
        XAssetClient::new(&env, &cfg.pool).add_collateral(&me, &amount);
        Ok(Self::cdp(env))
    }

    pub fn withdraw_collateral(env: Env, amount: i128) -> Result<CDPContract, Error> {
        positive(amount)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let me = env.current_contract_address();
        XAssetClient::new(&env, &cfg.pool).withdraw_collateral(&me, &amount);
        TokenClient::new(&env, &cfg.collateral).transfer(&me, &cfg.owner, &amount);
        Ok(Self::cdp(env))
    }

    pub fn borrow(env: Env, amount: i128) -> Result<CDPContract, Error> {
        positive(amount)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let me = env.current_contract_address();
        XAssetClient::new(&env, &cfg.pool).borrow_xasset(&me, &amount);
        TokenClient::new(&env, &cfg.debt).transfer(&me, &cfg.owner, &amount);
        Ok(Self::cdp(env))
    }

    /// Repay `amount` of xAsset (burned by EquitX).
    pub fn repay(env: Env, amount: i128) -> Result<CDPContract, Error> {
        positive(amount)?;
        let cfg = load(&env);
        cfg.owner.require_auth();
        let me = env.current_contract_address();
        TokenClient::new(&env, &cfg.debt).transfer(&cfg.owner, &me, &amount);
        let x = XAssetClient::new(&env, &cfg.pool);
        repay_with_interest(&env, &cfg, &x, amount);
        Ok(Self::cdp(env))
    }

    /// Point the Shield at a new engine version (owner only).
    pub fn set_engine(env: Env, engine: Address) {
        let mut cfg = load(&env);
        cfg.owner.require_auth();
        cfg.engine = engine.clone();
        env.storage().instance().set(&DataKey::Config, &cfg);
        EngineChanged { engine }.publish(&env);
    }

    // ----- engine -----

    /// Rescue: `debt_repaid` xAsset (already moved onto this Shield by the
    /// engine) is burned against the debt, then `collateral_out` XLM goes to
    /// the rescuer. EquitX rejects the withdrawal if the CDP would end under
    /// its minimum ratio, which reverts the whole rescue.
    pub fn rescue(env: Env, rescuer: Address, debt_repaid: i128, collateral_out: i128) -> Result<CDPContract, Error> {
        positive(debt_repaid)?;
        positive(collateral_out)?;
        let cfg = load(&env);
        cfg.engine.require_auth();
        let me = env.current_contract_address();
        if TokenClient::new(&env, &cfg.debt).balance(&me) < debt_repaid {
            return Err(Error::NotFunded);
        }
        let x = XAssetClient::new(&env, &cfg.pool);
        repay_with_interest(&env, &cfg, &x, debt_repaid);
        x.withdraw_collateral(&me, &collateral_out);
        TokenClient::new(&env, &cfg.collateral).transfer(&me, &rescuer, &collateral_out);
        Rescued {
            rescuer,
            debt_repaid,
            collateral_out,
        }
        .publish(&env);
        Ok(Self::cdp(env))
    }
}

// ----- helpers -----

fn load(env: &Env) -> Config {
    env.storage()
        .instance()
        .extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn positive(amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        Err(Error::InvalidAmount)
    } else {
        Ok(())
    }
}

/// EquitX collects interest in XLM when debt is repaid. The Shield pays it with
/// its own XLM and takes what is missing from the borrower's collateral, so a
/// rescue never waits for the borrower. XLM not used goes back to the collateral.
fn repay_with_interest(env: &Env, cfg: &Config, x: &XAssetClient, amount: i128) {
    let me = env.current_contract_address();
    let due = x.get_accrued_interest(&me).approval_amount;
    if due <= 0 {
        x.repay_debt(&me, &amount);
        return;
    }
    let xlm = TokenClient::new(env, &cfg.collateral);
    let missing = due - xlm.balance(&me);
    if missing > 0 {
        x.withdraw_collateral(&me, &missing);
    }
    xlm.approve(&me, &cfg.pool, &due, &(env.ledger().sequence() + 1));
    x.repay_debt(&me, &amount);
    xlm.approve(&me, &cfg.pool, &0, &env.ledger().sequence());
    let unused = xlm.balance(&me);
    if unused > 0 {
        allow_xlm_pull(env, cfg, unused);
        x.add_collateral(&me, &unused);
    }
}

/// EquitX pulls the XLM itself (`transfer(shield → xasset)` inside its own
/// call): authorize exactly that transfer, for this call only.
fn allow_xlm_pull(env: &Env, cfg: &Config, amount: i128) {
    let me = env.current_contract_address();
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: cfg.collateral.clone(),
                fn_name: Symbol::new(env, "transfer"),
                args: (me, cfg.pool.clone(), amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
}

#[cfg(test)]
mod test;
