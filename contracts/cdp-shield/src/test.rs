#![cfg(test)]
//! CDP Shield tests against the real EquitX xAsset contract (mainnet code).

extern crate std;

use super::*;
use soroban_sdk::{testutils::Address as _, token::TokenClient, Address};
use testkit::{equitx_world, EquitxWorld, ONE};

struct World<'a> {
    e: EquitxWorld<'a>,
    owner: Address,
    engine: Address,
    shield: CdpShieldClient<'a>,
}

fn setup<'a>() -> World<'a> {
    let e = equitx_world();
    let owner = Address::generate(&e.env);
    let engine = Address::generate(&e.env);
    e.mint_xlm(&owner, 100_000 * ONE);
    let id = e.env.register(CdpShield, (owner.clone(), engine.clone(), e.xbtc.address.clone(), e.xlm.clone()));
    let shield = CdpShieldClient::new(&e.env, &id);
    World { e, owner, engine, shield }
}

/// 40,000 XLM at $0.25 = $10,000 of collateral; 0.07 xBTC ($7,000): ratio 142.9 %.
fn open(w: &World) -> CDPContract {
    w.shield.open(&(40_000 * ONE), &(7 * ONE / 100))
}

#[test]
fn owner_opens_a_cdp_through_the_shield() {
    let w = setup();
    let c = open(&w);
    assert_eq!(c.xlm_deposited, 40_000 * ONE);
    assert_eq!(c.asset_lent, 7 * ONE / 100);
    assert_eq!(c.status, CDPStatus::Open);
    assert_eq!(c.collateralization_ratio, 14_285);
    assert_eq!(TokenClient::new(&w.e.env, &w.e.xbtc.address).balance(&w.owner), 7 * ONE / 100);
    assert_eq!(w.shield.kind(), KIND_EQUITX);
}

#[test]
fn owner_borrows_repays_and_withdraws() {
    let w = setup();
    open(&w);
    w.shield.borrow(&(ONE / 100));
    w.shield.repay(&(2 * ONE / 100));
    let c = w.shield.withdraw_collateral(&(1_000 * ONE));
    assert_eq!(c.asset_lent, 6 * ONE / 100);
    assert_eq!(c.xlm_deposited, 39_000 * ONE);
    assert_eq!(TokenClient::new(&w.e.env, &w.e.xlm).balance(&w.owner), 61_000 * ONE);
}

#[test]
fn rescue_repays_xbtc_and_pays_the_rescuer_in_xlm() {
    let w = setup();
    open(&w);
    // XLM -24 %: ratio 142.9 % -> 108.6 %, under EquitX's 110 %.
    w.e.adapter.set_shock(&w.e.xlm, &2_400);
    assert_eq!(w.shield.cdp().status, CDPStatus::Insolvent);

    // The engine moved 0.02 xBTC onto the Shield; the rescuer gets 8,500 XLM.
    let rescuer = Address::generate(&w.e.env);
    TokenClient::new(&w.e.env, &w.e.xbtc.address).transfer(&w.owner, &w.shield.address, &(2 * ONE / 100));
    let c = w.shield.rescue(&rescuer, &(2 * ONE / 100), &(8_500 * ONE));
    assert_eq!(c.asset_lent, 5 * ONE / 100);
    assert_eq!(c.xlm_deposited, 31_500 * ONE);
    assert_eq!(c.status, CDPStatus::Open);
    assert_eq!(TokenClient::new(&w.e.env, &w.e.xlm).balance(&rescuer), 8_500 * ONE);
}

#[test]
fn equitx_refuses_a_rescue_that_takes_too_much_xlm() {
    let w = setup();
    open(&w);
    w.e.adapter.set_shock(&w.e.xlm, &2_400);
    let rescuer = Address::generate(&w.e.env);
    TokenClient::new(&w.e.env, &w.e.xbtc.address).transfer(&w.owner, &w.shield.address, &(ONE / 100));
    assert!(w.shield.try_rescue(&rescuer, &(ONE / 100), &(20_000 * ONE)).is_err());
    assert_eq!(w.shield.cdp().asset_lent, 7 * ONE / 100);
}

#[test]
fn only_the_engine_rescues_and_it_must_be_funded() {
    let w = setup();
    open(&w);
    let rescuer = Address::generate(&w.e.env);
    assert_eq!(w.shield.try_rescue(&rescuer, &(ONE / 100), &(10 * ONE)), Err(Ok(Error::NotFunded)));
    w.e.env.set_auths(&[]);
    assert!(w.shield.try_rescue(&rescuer, &(ONE / 100), &(10 * ONE)).is_err());
    let _ = &w.engine;
}

/// Mainnet EquitX charges 1 % a year: everything must still work a month later.
#[test]
fn interest_of_one_percent_does_not_block_the_shield() {
    use soroban_sdk::testutils::Ledger;
    let w = setup();
    let sym = |s: &str| Symbol::new(&w.e.env, s);
    w.e.env.ledger().with_mut(|l| l.timestamp = 1_797_000_000);
    w.e.reflector.set(&sym("XLM"), &(testkit::R14 / 4));
    w.e.reflector.set(&sym("BTC"), &(100_000 * testkit::R14));
    w.e.xbtc.set_interest_rate(&100);
    open(&w);
    w.e.env.ledger().with_mut(|l| l.timestamp += 30 * 86_400);
    w.e.reflector.set(&sym("XLM"), &(testkit::R14 / 4));
    w.e.reflector.set(&sym("BTC"), &(100_000 * testkit::R14));
    let due = w.e.xbtc.get_accrued_interest(&w.shield.address).amount_in_xlm;
    assert!(due > 20 * ONE && due < 25 * ONE, "due {}", due); // $7,000 x 1 % / 12 = $5.8 = 23 XLM
    let xlm = TokenClient::new(&w.e.env, &w.e.xlm);

    let c = w.shield.repay(&(ONE / 100));
    assert_eq!(c.asset_lent, 6 * ONE / 100);
    assert_eq!(xlm.balance(&w.shield.address), 0); // nothing sleeps on the Shield
    let paid = 40_000 * ONE - c.xlm_deposited;
    assert!(paid > 0 && paid <= due, "paid {}", paid);

    let rescuer = Address::generate(&w.e.env);
    TokenClient::new(&w.e.env, &w.e.xbtc.address).transfer(&w.owner, &w.shield.address, &(2 * ONE / 100));
    let c = w.shield.rescue(&rescuer, &(2 * ONE / 100), &(5_000 * ONE));
    assert_eq!(c.asset_lent, 4 * ONE / 100);
    assert_eq!(c.status, CDPStatus::Open);
    assert_eq!(xlm.balance(&rescuer), 5_000 * ONE);
    assert_eq!(xlm.balance(&w.shield.address), 0);
}
