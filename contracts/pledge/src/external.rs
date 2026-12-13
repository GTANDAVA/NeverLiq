//! Interfaces the pledge desk talks to: the NeverLiq engine, a Shield account,
//! and a Trustless Work single-release escrow. Types mirror the originals
//! (same names and fields).

use soroban_sdk::{contractclient, contracttype, Address, Env, Map, String, Vec};

// ----- NeverLiq -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub fee: i128,
    pub fee_cap: i128,
    pub protocol_fee: i128,
    pub debt_repaid: i128,
    pub collateral_out: i128,
    pub protocol_out: i128,
    pub hf_before: i128,
}

#[allow(dead_code)]
#[contractclient(name = "EngineClient")]
pub trait RescueEngine {
    fn quote(env: Env, shield: Address) -> Quote;
    fn accept(env: Env, shield: Address, rescuer: Address, max_fee: i128) -> Quote;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub engine: Address,
    pub pool: Address,
    pub collateral: Address,
    pub debt: Address,
}

#[allow(dead_code)]
#[contractclient(name = "ShieldClient")]
pub trait ShieldAccount {
    fn config(env: Env) -> Config;
}

// ----- Trustless Work escrow (single release) -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Milestone {
    pub description: String,
    pub status: String,
    pub evidence: String,
    pub approved: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Roles {
    pub approver: Address,
    pub service_provider: Address,
    pub platform: Address,
    pub release_signer: Address,
    pub dispute_resolver: Address,
    pub receiver: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Flags {
    pub disputed: bool,
    pub released: bool,
    pub resolved: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Trustline {
    pub address: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub engagement_id: String,
    pub title: String,
    pub roles: Roles,
    pub description: String,
    pub amount: i128,
    pub platform_fee: u32,
    pub milestones: Vec<Milestone>,
    pub flags: Flags,
    pub trustline: Trustline,
    pub receiver_memo: u32,
}

#[allow(dead_code)]
#[contractclient(name = "EscrowClient")]
pub trait TrustlessWorkEscrow {
    fn get_escrow(env: Env) -> Escrow;
    fn approve_milestone(env: Env, milestone_index: u32, approver: Address);
    fn release_funds(env: Env, release_signer: Address, trustless_work_address: Address);
    fn dispute_escrow(env: Env, signer: Address);
    fn resolve_dispute(
        env: Env,
        dispute_resolver: Address,
        trustless_work_address: Address,
        distributions: Map<Address, i128>,
    );
}
