#![cfg(test)]
//! Rescue engine tests against the real EquitX xAsset contract (mainnet code).

extern crate std;

use super::*;
use cdp_shield::{CDPStatus, CdpShield, CdpShieldClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::TokenClient,
    Address,
};
use testkit::{equitx_world, EquitxWorld, ONE};

struct World<'a> {
    e: EquitxWorld<'a>,
    engine: EngineClient<'a>,
    shield: CdpShieldClient<'a>,
    treasury: Address,
}

fn settings() -> Settings {
    Settings {
        trigger_hf: 1_1000000,
        target_hf: 1_2500000,
        fee_step: 0_0005000,
        max_fee: 0_0500000,
        cap_share: 0_5000000,
    }
}

/// CDP: 40,000 XLM ($0.25 = $10,000) and 0.065 xBTC ($6,500) borrowed.
/// Ratio 153.8 %, health 1.3986 (EquitX minimum ratio 110 % = health 1.0).
fn setup<'a>() -> World<'a> {
    let e = equitx_world();
    let treasury = e.env.register(treasury::Treasury, (e.admin.clone(),));
    let engine = EngineClient::new(&e.env, &e.env.register(Engine, (e.admin.clone(), settings(), treasury.clone())));
    let owner = Address::generate(&e.env);
    e.mint_xlm(&owner, 40_000 * ONE);
    let id = e.env.register(
        CdpShield,
        (owner, engine.address.clone(), e.xbtc.address.clone(), e.xlm.clone()),
    );
    let shield = CdpShieldClient::new(&e.env, &id);
    shield.open(&(40_000 * ONE), &(65 * ONE / 1000));
    World { e, engine, shield, treasury }
}

/// A rescuer with xBTC: an EquitX user with a large CDP of their own.
fn rescuer_with_xbtc(w: &World) -> Address {
    let r = Address::generate(&w.e.env);
    w.e.mint_xlm(&r, 1_000_000 * ONE);
    w.e.xbtc.open_cdp(&r, &(1_000_000 * ONE), &(ONE / 2));
    let expiry = w.e.env.ledger().sequence() + 10_000;
    TokenClient::new(&w.e.env, &w.e.xbtc.address).approve(&r, &w.engine.address, &(ONE / 2), &expiry);
    r
}

fn close_to(a: i128, b: i128, tolerance: i128) -> bool {
    (a - b).abs() <= tolerance
}

#[test]
fn reads_an_equitx_cdp_like_a_blend_position() {
    let w = setup();
    let h = w.engine.health(&w.shield.address);
    assert!(close_to(h.hf, 1_3986013, 10), "hf {}", h.hf);
    assert_eq!(h.liability, 6_500 * ONE);
    // Liquidation on EquitX costs the borrower everything above 100 %: 10 %.
    assert_eq!(h.liq_premium, 0_1000000);
}

#[test]
fn rescue_saves_the_cdp_before_equitx_can_freeze_it() {
    let w = setup();
    w.e.adapter.set_shock(&w.e.xlm, &2_400); // XLM -24 %
    let before = w.engine.health(&w.shield.address);
    assert!(close_to(before.hf, 1_0629370, 10), "hf {}", before.hf);
    // Ratio 116.9 %: still above EquitX's 110 %, but under NeverLiq's trigger.
    assert_eq!(w.shield.cdp().status, CDPStatus::Open);
    w.engine.open(&w.shield.address);
    w.e.env.ledger().with_mut(|l| l.sequence_number += 20); // fee 1 %
    let q = w.engine.quote(&w.shield.address);
    assert_eq!(q.fee, 0_0100000);
    assert_eq!(q.fee_cap + q.protocol_fee, 0_0500000); // min(5 %, half of 10 %)

    let r = rescuer_with_xbtc(&w);
    let done = w.engine.accept(&w.shield.address, &r, &0_0100000);
    let after = w.engine.health(&w.shield.address);
    assert!(close_to(after.hf, 1_2500000, 1_000), "hf after {}", after.hf);
    assert_eq!(w.shield.cdp().status, CDPStatus::Open);

    // The rescuer paid xBTC worth X and received XLM worth X × 1.01.
    let xlm_got = TokenClient::new(&w.e.env, &w.e.xlm).balance(&r);
    assert_eq!(xlm_got, done.collateral_out);
    let paid_usd = done.debt_repaid * 100_000; // $100,000 per xBTC
    let got_usd = xlm_got * 19 / 100; // $0.19 per XLM after the shock
    assert!(close_to(got_usd, paid_usd * 101 / 100, ONE), "{} vs {}", got_usd, paid_usd);

    // NeverLiq's treasury received 0.25 % of the debt, in XLM.
    let xlm = TokenClient::new(&w.e.env, &w.e.xlm);
    assert_eq!(xlm.balance(&w.treasury), done.protocol_out);
    assert!(close_to(done.protocol_out * 19 / 100, paid_usd * 25 / 10_000, ONE / 100));
    assert_eq!(xlm.balance(&w.engine.address), 0);
}

#[test]
fn healthy_cdp_cannot_be_auctioned() {
    let w = setup();
    assert_eq!(w.engine.try_open(&w.shield.address), Err(Ok(Error::NotAtRisk)));
}

/// Mainnet EquitX charges 1 % a year: a rescue a month later pays it from the collateral.
#[test]
fn rescue_works_with_mainnet_interest() {
    let w = setup();
    let sym = |s: &str| soroban_sdk::Symbol::new(&w.e.env, s);
    let prices = |t: u64| {
        w.e.env.ledger().with_mut(|l| l.timestamp = t);
        w.e.reflector.set(&sym("XLM"), &(testkit::R14 / 4));
        w.e.reflector.set(&sym("BTC"), &(100_000 * testkit::R14));
    };
    prices(1_797_000_000);
    w.e.xbtc.set_interest_rate(&100);
    let owner = Address::generate(&w.e.env);
    w.e.mint_xlm(&owner, 40_000 * ONE);
    let id = w.e.env.register(
        CdpShield,
        (owner, w.engine.address.clone(), w.e.xbtc.address.clone(), w.e.xlm.clone()),
    );
    let shield = CdpShieldClient::new(&w.e.env, &id);
    shield.open(&(40_000 * ONE), &(65 * ONE / 1000));

    prices(1_797_000_000 + 30 * 86_400);
    assert!(w.e.xbtc.get_accrued_interest(&id).amount > 0);
    w.e.adapter.set_shock(&w.e.xlm, &2_400);
    w.engine.open(&id);
    w.e.env.ledger().with_mut(|l| l.sequence_number += 20);
    let r = rescuer_with_xbtc(&w);
    w.engine.accept(&id, &r, &0_0100000);
    let after = w.engine.health(&id);
    assert!(close_to(after.hf, 1_2500000, 20_000), "hf after {}", after.hf);
    assert_eq!(shield.cdp().status, CDPStatus::Open);
}
