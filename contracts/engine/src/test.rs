#![cfg(test)]
//! Rescue engine tests against a real Blend v2 pool.

extern crate std;

use super::*;
use shield::{Shield, ShieldClient as TestShieldClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::TokenClient,
    Address,
};
use testkit::{blend_world, BlendWorld, ONE};
use treasury::Treasury;

struct World<'a> {
    b: BlendWorld<'a>,
    engine: EngineClient<'a>,
    shield: TestShieldClient<'a>,
    treasury: Address,
}

fn default_settings() -> Settings {
    Settings {
        trigger_hf: 1_1000000,
        target_hf: 1_2500000,
        fee_step: 0_0005000, // +0.05 % per ledger
        max_fee: 0_0500000,  // never more than 5 %
        cap_share: 0_5000000, // never more than half the liquidation premium
    }
}

/// Engine + one Shield: 10,000 XLM ($0.25) as collateral, 1,000 USDC borrowed.
fn setup<'a>() -> World<'a> {
    let b = blend_world();
    let treasury = b.env.register(Treasury, (b.admin.clone(),));
    setup_with(b, treasury)
}

fn setup_with<'a>(b: BlendWorld<'a>, treasury: Address) -> World<'a> {
    let engine_id = b
        .env
        .register(Engine, (b.admin.clone(), default_settings(), treasury.clone()));
    let engine = EngineClient::new(&b.env, &engine_id);
    let owner = Address::generate(&b.env);
    b.mint(&b.xlm, &owner, 10_000 * ONE);
    let shield_id = b.env.register(
        Shield,
        (
            owner,
            engine_id,
            b.pool.address.clone(),
            b.xlm.clone(),
            b.usdc.clone(),
        ),
    );
    let shield = TestShieldClient::new(&b.env, &shield_id);
    shield.deposit_collateral(&(10_000 * ONE));
    shield.borrow(&(1_000 * ONE));
    World { b, engine, shield, treasury }
}

fn advance(w: &World, ledgers: u32) {
    w.b.env.ledger().with_mut(|l| l.sequence_number += ledgers);
}

fn close_to(a: i128, b: i128, tolerance: i128) -> bool {
    (a - b).abs() <= tolerance
}

#[test]
fn health_matches_blend_math() {
    let w = setup();
    let h = w.engine.health(&w.shield.address);
    // (2,500 × 0.75) ÷ (1,000 ÷ 0.75) = 1.40625
    assert!(close_to(h.hf, 1_4062500, 100), "hf = {}", h.hf);
    // Blend v2 liquidation premium: (1 − 0.75 × 0.75) ÷ 2 = 21.875 %
    assert!(close_to(h.liq_premium, 0_2187500, 10), "premium = {}", h.liq_premium);
}

#[test]
fn no_auction_while_healthy() {
    let w = setup();
    assert_eq!(w.engine.try_open(&w.shield.address), Err(Ok(Error::NotAtRisk)));
}

#[test]
fn fee_starts_at_zero_rises_and_stops_at_the_cap() {
    let w = setup();
    w.b.feed.set_price(&w.b.xlm, &0_1900000); // health ≈ 1.07
    w.engine.open(&w.shield.address);

    assert_eq!(w.engine.quote(&w.shield.address).fee, 0);
    advance(&w, 20);
    assert_eq!(w.engine.quote(&w.shield.address).fee, 0_0100000); // 1 %
    advance(&w, 1_000);
    let q = w.engine.quote(&w.shield.address);
    // 4.75 % for the rescuer + 0.25 % for NeverLiq: 5 % in all, never more.
    assert_eq!(q.fee, 0_0475000);
    assert_eq!(q.fee_cap, 0_0475000);
    assert_eq!(q.protocol_fee, 0_0025000);
}

#[test]
fn rescue_brings_health_back_to_target() {
    let w = setup();
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    let before = w.engine.open(&w.shield.address);
    assert!(before.hf < 1_1000000);

    advance(&w, 40); // fee 2 %
    let rescuer = Address::generate(&w.b.env);
    w.b.mint(&w.b.usdc, &rescuer, 1_000 * ONE);
    approve_engine(&w, &rescuer);
    let q = w.engine.accept(&w.shield.address, &rescuer, &0_0200000);
    assert_eq!(q.fee, 0_0200000);

    let after = w.engine.health(&w.shield.address);
    std::println!("before hf={} | fee={} repaid={} out={} | after hf={}", before.hf, q.fee, q.debt_repaid, q.collateral_out, after.hf);
    assert!(close_to(after.hf, 1_2500000, 0_0010000), "hf after = {}", after.hf);
    assert_eq!(w.engine.auction(&w.shield.address), None);

    // The rescuer paid `debt_repaid` USDC and got `collateral_out` XLM.
    let usdc = TokenClient::new(&w.b.env, &w.b.usdc);
    let xlm = TokenClient::new(&w.b.env, &w.b.xlm);
    assert_eq!(usdc.balance(&rescuer), 1_000 * ONE - q.debt_repaid);
    assert_eq!(xlm.balance(&rescuer), q.collateral_out);
    // Value received ≤ value paid × (1 + fee): the borrower pays at most the fee.
    let received = q.collateral_out * 0_1900000 / ONE;
    assert!(received <= q.debt_repaid * (ONE + q.fee) / ONE);

    // NeverLiq's treasury got 0.25 % of the debt repaid; the engine kept nothing.
    assert_eq!(xlm.balance(&w.treasury), q.protocol_out);
    let fee_value = q.protocol_out * 0_1900000 / ONE;
    assert!(close_to(fee_value, q.debt_repaid * 25 / 10_000, 2), "{}", fee_value);
    assert_eq!((xlm.balance(&w.engine.address), usdc.balance(&w.engine.address)), (0, 0));
}

#[test]
fn fee_cap_is_always_below_the_platform_liquidation_premium() {
    let w = setup();
    // Even with an absurd ceiling, the cap stays at half the liquidation premium.
    let mut s = default_settings();
    s.max_fee = 0_9000000;
    w.engine.set_settings(&s);
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    w.engine.open(&w.shield.address);
    advance(&w, 10_000);
    let q = w.engine.quote(&w.shield.address);
    let h = w.engine.health(&w.shield.address);
    assert_eq!(q.fee, q.fee_cap);
    assert!(q.fee_cap + q.protocol_fee < h.liq_premium);
    assert!(close_to(q.fee_cap + q.protocol_fee, 0_1093750, 10)); // 21.875 % ÷ 2
}

/// The borrower's total cost stays under the cap even if the cap is tiny, and the rescuer keeps at least half.
#[test]
fn protocol_fee_shrinks_under_a_tiny_cap() {
    let w = setup();
    let mut s = default_settings();
    s.max_fee = 0_0030000; // 0.3 % in all
    w.engine.set_settings(&s);
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    w.engine.open(&w.shield.address);
    advance(&w, 1_000);
    let q = w.engine.quote(&w.shield.address);
    assert_eq!((q.fee, q.protocol_fee), (0_0015000, 0_0015000));
}

#[test]
fn a_treasury_that_cannot_receive_never_blocks_a_rescue() {
    let b = blend_world();
    // A classic account that does not hold the asset: the transfer to it fails.
    let broken = Address::from_str(&b.env, "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7");
    let w = setup_with(b, broken);
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    w.engine.open(&w.shield.address);
    advance(&w, 20);
    let rescuer = Address::generate(&w.b.env);
    w.b.mint(&w.b.usdc, &rescuer, 1_000 * ONE);
    approve_engine(&w, &rescuer);
    let quoted = w.engine.quote(&w.shield.address);
    let q = w.engine.accept(&w.shield.address, &rescuer, &0_0100000);

    assert!(close_to(w.engine.health(&w.shield.address).hf, 1_2500000, 0_0010000));
    assert!(quoted.protocol_out > 0);
    assert_eq!(q.protocol_out, 0);
    assert_eq!(q.collateral_out, quoted.collateral_out + quoted.protocol_out);
    let xlm = TokenClient::new(&w.b.env, &w.b.xlm);
    assert_eq!(xlm.balance(&rescuer), q.collateral_out);
    assert_eq!(xlm.balance(&w.engine.address), 0);
}

/// Saving a loan with no rescue costs nothing.
#[test]
fn no_rescue_no_fee() {
    let w = setup();
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    w.engine.open(&w.shield.address);
    advance(&w, 100);
    w.b.feed.set_price(&w.b.xlm, &0_2500000);
    w.engine.cancel(&w.shield.address);
    assert_eq!(TokenClient::new(&w.b.env, &w.b.xlm).balance(&w.treasury), 0);
}

#[test]
fn rescuer_protected_against_fee_moving() {
    let w = setup();
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    w.engine.open(&w.shield.address);
    advance(&w, 40); // fee 2 %
    let rescuer = Address::generate(&w.b.env);
    w.b.mint(&w.b.usdc, &rescuer, 1_000 * ONE);
    approve_engine(&w, &rescuer);
    assert_eq!(
        w.engine.try_accept(&w.shield.address, &rescuer, &0_0100000),
        Err(Ok(Error::FeeTooHigh))
    );
}

#[test]
fn one_auction_at_a_time_and_cancel_when_price_recovers() {
    let w = setup();
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    w.engine.open(&w.shield.address);
    assert_eq!(w.engine.try_open(&w.shield.address), Err(Ok(Error::AuctionOpen)));
    assert_eq!(w.engine.try_cancel(&w.shield.address), Err(Ok(Error::StillAtRisk)));

    w.b.feed.set_price(&w.b.xlm, &0_2500000);
    w.engine.cancel(&w.shield.address);
    assert_eq!(w.engine.auction(&w.shield.address), None);
}

#[test]
fn bad_settings_refused() {
    let w = setup();
    let mut s = default_settings();
    s.target_hf = 1_0500000; // below trigger
    assert_eq!(w.engine.try_set_settings(&s), Err(Ok(Error::BadSettings)));
}

/// One-time step for an outside rescuer: allow the engine to pull USDC.
fn approve_engine(w: &World, rescuer: &Address) {
    let expiry = w.b.env.ledger().sequence() + 100_000;
    TokenClient::new(&w.b.env, &w.b.usdc).approve(rescuer, &w.engine.address, &(1_000 * ONE), &expiry);
}

#[test]
fn rescuer_without_allowance_cannot_rescue() {
    let w = setup();
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    w.engine.open(&w.shield.address);
    let rescuer = Address::generate(&w.b.env);
    w.b.mint(&w.b.usdc, &rescuer, 1_000 * ONE);
    assert!(w.engine.try_accept(&w.shield.address, &rescuer, &0_0500000).is_err());
}
