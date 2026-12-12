//! The part of the EquitX xAsset interface the CDP Shield uses.
//! Types mirror the deployed contract (same names, same fields).

use soroban_sdk::{contractclient, contracttype, Address, Env};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CDPStatus {
    Open,
    Insolvent,
    Frozen,
    Closed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Interest {
    pub amount: i128,
    pub paid: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CDPContract {
    pub accrued_interest: Interest,
    pub asset_lent: i128,
    pub collateralization_ratio: u32,
    pub last_interest_time: u64,
    pub lender: Address,
    pub status: CDPStatus,
    pub xlm_deposited: i128,
}

/// Interest due on a CDP, in xAsset and in XLM (EquitX collects it in XLM).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InterestDetail {
    pub amount: i128,
    pub amount_in_xlm: i128,
    pub approval_amount: i128,
    pub last_interest_time: u64,
    pub paid: i128,
}

#[allow(dead_code)]
#[contractclient(name = "XAssetClient")]
pub trait XAsset {
    fn cdp(env: Env, lender: Address) -> CDPContract;
    fn open_cdp(env: Env, lender: Address, collateral: i128, asset_lent: i128);
    fn add_collateral(env: Env, lender: Address, amount: i128);
    fn withdraw_collateral(env: Env, lender: Address, amount: i128);
    fn borrow_xasset(env: Env, lender: Address, amount: i128);
    fn get_accrued_interest(env: Env, lender: Address) -> InterestDetail;
    fn repay_debt(env: Env, lender: Address, amount: i128);
}
