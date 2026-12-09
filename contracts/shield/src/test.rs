#![cfg(test)]
//! Shield account tests against a real Blend v2 pool deployed in the test env.

extern crate std;

use super::*;
use soroban_sdk::{testutils::Address as _, token::TokenClient, Address};
use testkit::{blend_world, BlendWorld, ONE};

struct World<'a> {
    b: BlendWorld<'a>,
    owner: Address,
    engine: Address,
    shield: ShieldClient<'a>,
}

fn setup<'a>() -> World<'a> {
    let b = blend_world();
    let owner = Address::generate(&b.env);
    let engine = Address::generate(&b.env);
    b.mint(&b.xlm, &owner, 10_000 * ONE);
    let shield_id = b.env.register(
        Shield,
        (
            owner.clone(),
            engine.clone(),
            b.pool.address.clone(),
            b.xlm.clone(),
            b.usdc.clone(),
        ),
    );
    let shield = ShieldClient::new(&b.env, &shield_id);
    World {
        b,
        owner,
        engine,
        shield,
    }
}

/// 10,000 XLM at $0.25 as collateral, 1,000 USDC borrowed.
fn open_position(w: &World) {
    w.shield.deposit_collateral(&(10_000 * ONE));
    w.shield.borrow(&(1_000 * ONE));
}

fn debt_of(w: &World) -> i128 {
    w.shield.positions().liabilities.get(1).unwrap_or(0)
}

fn collateral_of(w: &World) -> i128 {
    w.shield.positions().collateral.get(0).unwrap_or(0)
}

#[test]
fn owner_opens_a_position_through_the_shield() {
    let w = setup();
    open_position(&w);

    assert!(collateral_of(&w) > 0);
    assert!(debt_of(&w) > 0);
    let usdc = TokenClient::new(&w.b.env, &w.b.usdc);
    assert_eq!(usdc.balance(&w.owner), 1_000 * ONE);
    assert_eq!(usdc.balance(&w.shield.address), 0);
    assert_eq!(TokenClient::new(&w.b.env, &w.b.xlm).balance(&w.owner), 0);
    let direct = w.b.pool.get_positions(&w.shield.address);
    assert_eq!(direct.liabilities.get(1), w.shield.positions().liabilities.get(1));
}

#[test]
fn rescue_after_a_price_drop() {
    let w = setup();
    open_position(&w);

    // XLM falls from $0.25 to $0.19.
    w.b.feed.set_price(&w.b.xlm, &0_1900000);

    // The engine has already moved the rescuer's 300 USDC onto the Shield.
    // 300 USDC repaid, 300 * 1.03 / 0.19 = 1,626.3157894 XLM out.
    let rescuer = Address::generate(&w.b.env);
    w.b.mint(&w.b.usdc, &w.shield.address, 300 * ONE);
    let debt_before = debt_of(&w);
    let coll_before = collateral_of(&w);
    let collateral_out = 1_626_3157894;

    w.shield.rescue(&rescuer, &(300 * ONE), &collateral_out);

    let signers: std::vec::Vec<Address> = w.b.env.auths().iter().map(|a| a.0.clone()).collect();
    assert!(signers.contains(&w.engine));
    assert!(!signers.contains(&w.owner));

    assert!(debt_of(&w) < debt_before);
    assert!(collateral_of(&w) < coll_before);
    assert_eq!(TokenClient::new(&w.b.env, &w.b.xlm).balance(&rescuer), collateral_out);
    assert_eq!(TokenClient::new(&w.b.env, &w.b.usdc).balance(&rescuer), 0);
}

#[test]
fn blend_refuses_a_rescue_that_takes_too_much_collateral() {
    let w = setup();
    open_position(&w);
    w.b.feed.set_price(&w.b.xlm, &0_1900000);

    let rescuer = Address::generate(&w.b.env);
    w.b.mint(&w.b.usdc, &w.shield.address, 100 * ONE);
    let res = w.shield.try_rescue(&rescuer, &(100 * ONE), &(5_000 * ONE));
    assert!(res.is_err());
    // Everything reverted: the USDC is still there, no collateral went out.
    let usdc = TokenClient::new(&w.b.env, &w.b.usdc);
    assert_eq!(usdc.balance(&w.shield.address), 100 * ONE);
    assert_eq!(TokenClient::new(&w.b.env, &w.b.xlm).balance(&rescuer), 0);
}

#[test]
fn rescue_needs_the_money_on_the_shield() {
    let w = setup();
    open_position(&w);
    let rescuer = Address::generate(&w.b.env);
    assert_eq!(
        w.shield.try_rescue(&rescuer, &(100 * ONE), &(10 * ONE)),
        Err(Ok(Error::NotFunded))
    );
}

#[test]
fn repay_more_than_owed_returns_the_change() {
    let w = setup();
    open_position(&w);
    w.b.mint(&w.b.usdc, &w.owner, 500 * ONE);
    w.shield.repay(&(1_500 * ONE));
    assert_eq!(debt_of(&w), 0);
    let left = TokenClient::new(&w.b.env, &w.b.usdc).balance(&w.owner);
    assert!(left >= 499 * ONE && left <= 500 * ONE);
    assert_eq!(TokenClient::new(&w.b.env, &w.b.usdc).balance(&w.shield.address), 0);
}

#[test]
fn borrow_needs_the_owner() {
    let w = setup();
    open_position(&w);
    w.shield.borrow(&(10 * ONE));
    assert_eq!(w.b.env.auths()[0].0, w.owner);
}

#[test]
fn owner_can_change_engine() {
    let w = setup();
    let new_engine = Address::generate(&w.b.env);
    w.shield.set_engine(&new_engine);
    assert_eq!(w.b.env.auths()[0].0, w.owner);
    assert_eq!(w.shield.config().engine, new_engine);
}

#[test]
fn zero_amounts_refused() {
    let w = setup();
    assert_eq!(w.shield.try_borrow(&0), Err(Ok(Error::InvalidAmount)));
    let r = Address::generate(&w.b.env);
    assert_eq!(w.shield.try_rescue(&r, &0, &1), Err(Ok(Error::InvalidAmount)));
}
