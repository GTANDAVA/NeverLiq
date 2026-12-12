//! Test token tap (testnet only): hands a fixed amount of a test token,
//! once per address, so anyone trying the app can open a loan on a pool
//! whose collateral the app cannot otherwise give (e.g. CETES on pool B).
//! The tap holds the tokens itself; it has no admin and no way to move
//! them other than `drip`.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient, Address, Env,
};

const DAY_IN_LEDGERS: u32 = 17_280;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Token,
    Amount,
    Claimed(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyClaimed = 1,
    Empty = 2,
    BadAmount = 3,
}

#[contractevent]
pub struct Dripped {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contract]
pub struct Tap;

#[contractimpl]
impl Tap {
    pub fn __constructor(env: Env, token: Address, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::Amount, &amount);
        Ok(())
    }

    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Token).unwrap()
    }

    pub fn amount(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::Amount).unwrap()
    }

    pub fn claimed(env: Env, to: Address) -> bool {
        env.storage().persistent().has(&DataKey::Claimed(to))
    }

    /// Send the fixed amount to `to`, once per address.
    pub fn drip(env: Env, to: Address) -> Result<i128, Error> {
        let key = DataKey::Claimed(to.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::AlreadyClaimed);
        }
        let token = TokenClient::new(&env, &Self::token(env.clone()));
        let amount = Self::amount(env.clone());
        let me = env.current_contract_address();
        if token.balance(&me) < amount {
            return Err(Error::Empty);
        }
        env.storage().persistent().set(&key, &true);
        env.storage().persistent().extend_ttl(&key, 30 * DAY_IN_LEDGERS, 120 * DAY_IN_LEDGERS);
        env.storage().instance().extend_ttl(30 * DAY_IN_LEDGERS, 120 * DAY_IN_LEDGERS);
        token.transfer(&me, &to, &amount);
        Dripped { to, amount }.publish(&env);
        Ok(amount)
    }
}

#[cfg(test)]
mod test;
