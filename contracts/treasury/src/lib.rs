#![no_std]
//! NeverLiq treasury: where the engine sends the protocol fee of each rescue.
//!
//! It holds only NeverLiq's own revenue, never borrowers' or depositors' money.
//! Anyone can read its balances on the token contracts; only the admin can
//! withdraw. Being a contract, it needs no trustline to receive an asset.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    Address, Env,
};

const DAY_IN_LEDGERS: u32 = 17_280;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
}

#[contractevent]
pub struct Withdrawn {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

#[contract]
pub struct Treasury;

#[contractimpl]
impl Treasury {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .extend_ttl(30 * DAY_IN_LEDGERS, 60 * DAY_IN_LEDGERS);
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// Admin only: send `amount` of `token` to `to`.
    pub fn withdraw(env: Env, token: Address, to: Address, amount: i128) -> Result<(), Error> {
        Self::admin(env.clone()).require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        Withdrawn { token, to, amount }.publish(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
