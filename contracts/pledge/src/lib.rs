#![no_std]
//! NeverLiq Rescue Pledges, held in Trustless Work escrows.
//!
//! A backer (an outside rescuer) promises to rescue one loan, and proves it:
//! their USDC sits in a Trustless Work single-release escrow, not in their
//! wallet. Borrowers and the rescue market can see the money is there.
//!
//! Escrow roles (checked by `register`):
//! - approver, release signer, receiver, dispute resolver = this contract:
//!   the money can only leave through `rescue` or `cancel` below;
//! - service provider = the backer (the one who provides the rescue);
//! - platform = the NeverLiq admin, platform fee 0;
//! - one milestone, "rescue a NeverLiq loan", approved by this contract at the
//!   moment of the rescue.
//!
//! `rescue(escrow, shield)`: anyone (a keeper) can call it once the auction
//! fee reached the backer's minimum. This contract approves the milestone,
//! releases the escrow to itself, rescues the loan through the engine, and
//! sends the backer what came out: the collateral (debt × (1 + fee)) and the
//! USDC not used.
//! `cancel(escrow)`: the backer takes the pledge back (they open a dispute,
//! this contract resolves it: all the escrow balance to the backer).
//!
//! Each escrow pays a 0.3 % fee on what leaves it, sent to `trustless_work_fee_to`
//! (our admin account on testnet; Trustless Work's own address on mainnet).

mod external;

use external::{EngineClient, Escrow, EscrowClient, Quote, ShieldClient};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, map,
    token::TokenClient, Address, Env, Vec,
};

const DAY_IN_LEDGERS: u32 = 17_280;
/// Escrow fee: 0.3 % of what is released.
const TW_FEE_BPS: i128 = 30;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pledge {
    pub backer: Address,
    /// Only rescue once the auction fee reaches this (7 decimals, 0_0050000 = 0.5 %).
    pub min_fee: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Engine,
    Usdc,
    TwFeeTo,
    /// Escrows with an open pledge, in registration order.
    Open,
    Pledge(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// The escrow's roles, token or flags do not lock the money for rescues.
    WrongEscrow = 1,
    NotFunded = 2,
    UnknownPledge = 3,
    WrongShield = 4,
    FeeBelowPledgeMin = 5,
    TooLarge = 6,
    InvalidMinFee = 7,
}

#[contractevent]
pub struct Pledged {
    #[topic]
    pub escrow: Address,
    pub backer: Address,
    pub amount: i128,
    pub min_fee: i128,
}

#[contractevent]
pub struct PledgeUsed {
    #[topic]
    pub escrow: Address,
    pub shield: Address,
    pub fee: i128,
    pub debt_repaid: i128,
    pub collateral_out: i128,
}

#[contractevent]
pub struct PledgeCancelled {
    #[topic]
    pub escrow: Address,
    pub refunded: i128,
}

#[contract]
pub struct PledgeDesk;

#[contractimpl]
impl PledgeDesk {
    pub fn __constructor(env: Env, admin: Address, engine: Address, usdc: Address, trustless_work_fee_to: Address) {
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Engine, &engine);
        s.set(&DataKey::Usdc, &usdc);
        s.set(&DataKey::TwFeeTo, &trustless_work_fee_to);
        s.set(&DataKey::Open, &Vec::<Address>::new(&env));
    }

    // ----- read -----

    pub fn pledge(env: Env, escrow: Address) -> Option<Pledge> {
        env.storage().persistent().get(&DataKey::Pledge(escrow))
    }

    /// Open pledges (escrow addresses).
    pub fn open(env: Env) -> Vec<Address> {
        get(&env, &DataKey::Open)
    }

    /// USDC usable for a rescue from this escrow, after the Trustless Work fee.
    pub fn capacity(env: Env, escrow: Address) -> i128 {
        let usdc: Address = get(&env, &DataKey::Usdc);
        let bal = TokenClient::new(&env, &usdc).balance(&escrow);
        bal - bal * TW_FEE_BPS / 10_000
    }

    // ----- backer -----

    /// Register a funded Trustless Work escrow as a rescue pledge.
    pub fn register(env: Env, escrow: Address, min_fee: i128) -> Result<Pledge, Error> {
        if !(0..=0_0500000).contains(&min_fee) {
            return Err(Error::InvalidMinFee);
        }
        let e: Escrow = EscrowClient::new(&env, &escrow).get_escrow();
        let backer = e.roles.service_provider.clone();
        backer.require_auth();
        check_escrow(&env, &e)?;
        let usdc: Address = get(&env, &DataKey::Usdc);
        if TokenClient::new(&env, &usdc).balance(&escrow) < e.amount {
            return Err(Error::NotFunded);
        }
        let pledge = Pledge { backer: backer.clone(), min_fee };
        let key = DataKey::Pledge(escrow.clone());
        env.storage().persistent().set(&key, &pledge);
        env.storage().persistent().extend_ttl(&key, 30 * DAY_IN_LEDGERS, 120 * DAY_IN_LEDGERS);
        let mut open: Vec<Address> = get(&env, &DataKey::Open);
        open.push_back(escrow.clone());
        env.storage().instance().set(&DataKey::Open, &open);
        bump(&env);
        Pledged { escrow, backer, amount: e.amount, min_fee }.publish(&env);
        Ok(pledge)
    }

    /// The backer takes the pledge back: all the escrow balance, minus the
    /// Trustless Work fee, returns to them.
    pub fn cancel(env: Env, escrow: Address) -> Result<i128, Error> {
        let p = load(&env, &escrow)?;
        p.backer.require_auth();
        let me = env.current_contract_address();
        let usdc: Address = get(&env, &DataKey::Usdc);
        let bal = TokenClient::new(&env, &usdc).balance(&escrow);
        let tw = EscrowClient::new(&env, &escrow);
        // The backer opens the dispute (Trustless Work: the resolver cannot), this
        // contract resolves it: everything back to the backer.
        tw.dispute_escrow(&p.backer);
        tw.resolve_dispute(&me, &get(&env, &DataKey::TwFeeTo), &map![&env, (p.backer.clone(), bal)]);
        let refunded = bal - bal * TW_FEE_BPS / 10_000;
        close(&env, &escrow);
        PledgeCancelled { escrow, refunded }.publish(&env);
        Ok(refunded)
    }

    // ----- rescue -----

    /// Use the pledge in `escrow` to rescue `shield`. Anyone can call it.
    pub fn rescue(env: Env, escrow: Address, shield: Address) -> Result<Quote, Error> {
        let p = load(&env, &escrow)?;
        let me = env.current_contract_address();
        let usdc: Address = get(&env, &DataKey::Usdc);
        let engine: Address = get(&env, &DataKey::Engine);

        let cfg = ShieldClient::new(&env, &shield).config();
        if cfg.debt != usdc || cfg.engine != engine {
            return Err(Error::WrongShield);
        }
        let eng = EngineClient::new(&env, &engine);
        let q = eng.quote(&shield);
        if q.fee < p.min_fee {
            return Err(Error::FeeBelowPledgeMin);
        }
        if q.debt_repaid > Self::capacity(env.clone(), escrow.clone()) {
            return Err(Error::TooLarge);
        }

        // Trustless Work: the milestone "rescue a NeverLiq loan" is done now;
        // release the escrow to this contract.
        let tw = EscrowClient::new(&env, &escrow);
        tw.approve_milestone(&0, &me);
        tw.release_funds(&me, &get(&env, &DataKey::TwFeeTo));

        // Rescue: the engine pulls exactly this rescue's USDC, for this call only.
        let token = TokenClient::new(&env, &usdc);
        let seq = env.ledger().sequence();
        token.approve(&me, &engine, &q.debt_repaid, &(seq + 1));
        let done = eng.accept(&shield, &me, &q.fee);
        token.approve(&me, &engine, &0, &seq);

        // Everything that came out goes to the backer.
        let coll = TokenClient::new(&env, &cfg.collateral);
        coll.transfer(&me, &p.backer, &coll.balance(&me));
        let left = token.balance(&me);
        if left > 0 {
            token.transfer(&me, &p.backer, &left);
        }
        close(&env, &escrow);
        PledgeUsed {
            escrow,
            shield,
            fee: done.fee,
            debt_repaid: done.debt_repaid,
            collateral_out: done.collateral_out,
        }
        .publish(&env);
        Ok(done)
    }
}

// ----- helpers -----

fn get<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey) -> T {
    env.storage().instance().get(key).unwrap()
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
}

fn load(env: &Env, escrow: &Address) -> Result<Pledge, Error> {
    bump(env);
    env.storage()
        .persistent()
        .get(&DataKey::Pledge(escrow.clone()))
        .ok_or(Error::UnknownPledge)
}

fn close(env: &Env, escrow: &Address) {
    env.storage().persistent().remove(&DataKey::Pledge(escrow.clone()));
    let open: Vec<Address> = get(env, &DataKey::Open);
    let mut kept = Vec::new(env);
    for a in open.iter() {
        if &a != escrow {
            kept.push_back(a);
        }
    }
    env.storage().instance().set(&DataKey::Open, &kept);
}

/// The escrow must lock the backer's USDC so that only this contract can move it.
fn check_escrow(env: &Env, e: &Escrow) -> Result<(), Error> {
    let me = env.current_contract_address();
    let admin: Address = get(env, &DataKey::Admin);
    let usdc: Address = get(env, &DataKey::Usdc);
    let r = &e.roles;
    let locked = r.approver == me
        && r.release_signer == me
        && r.receiver == me
        && r.dispute_resolver == me
        && r.platform == admin
        && e.platform_fee == 0
        && e.trustline.address == usdc
        && e.milestones.len() == 1
        && !e.flags.released
        && !e.flags.disputed
        && !e.flags.resolved
        && e.amount > 0;
    if locked {
        Ok(())
    } else {
        Err(Error::WrongEscrow)
    }
}

#[cfg(test)]
mod test;
