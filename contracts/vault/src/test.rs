#![cfg(test)]
//! Rescue Vault tests: real Blend v2 pool + real engine + real Shield.

extern crate std;

use super::*;
use engine::{Engine, EngineClient as TestEngineClient, Settings};
use shield::{Shield, ShieldClient as TestShieldClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::TokenClient,
    Address,
};
use testkit::{blend_world, BlendWorld, ONE};

struct World<'a> {
    b: BlendWorld<'a>,
    engine: TestEngineClient<'a>,
    shield: TestShieldClient<'a>,
    vault: VaultClient<'a>,
    alice: Address,
    bob: Address,
}

fn limits() -> Limits {
    Limits {
        min_fee: 0_0100000,   // the vault steps in from 1 %
        max_share: 0_5000000, // at most half its USDC per rescue
        min_hf: 1_0000000,    // never a position already liquidatable
    }
}

fn setup<'a>() -> World<'a> {
    let b = blend_world();
    let settings = Settings {
        trigger_hf: 1_1000000,
        target_hf: 1_2500000,
        fee_step: 0_0005000,
        max_fee: 0_0500000,
        cap_share: 0_5000000,
    };
    let engine_id = b.env.register(Engine, (b.admin.clone(), settings, b.env.register(treasury::Treasury, (b.admin.clone(),))));
    let engine = TestEngineClient::new(&b.env, &engine_id);

    let owner = Address::generate(&b.env);
    b.mint(&b.xlm, &owner, 10_000 * ONE);
    let shield_id = b.env.register(
        Shield,
        (
            owner,
            engine_id.clone(),
            b.pool.address.clone(),
            b.xlm.clone(),
            b.usdc.clone(),
        ),
    );
    let shield = TestShieldClient::new(&b.env, &shield_id);
    shield.deposit_collateral(&(10_000 * ONE));
    shield.borrow(&(1_000 * ONE));

    let vault_id = b.env.register(
        Vault,
        (
            b.admin.clone(),
            engine_id,
            b.usdc.clone(),
            b.feed.address.clone(),
            limits(),
        ),
    );
    let vault = VaultClient::new(&b.env, &vault_id);
    let alice = Address::generate(&b.env);
    let bob = Address::generate(&b.env);
    b.mint(&b.usdc, &alice, 2_000 * ONE);
    b.mint(&b.usdc, &bob, 1_000 * ONE);
    vault.deposit(&alice, &(2_000 * ONE));
    vault.deposit(&bob, &(1_000 * ONE));

    World {
        b,
        engine,
        shield,
        vault,
        alice,
        bob,
    }
}

fn advance(w: &World, ledgers: u32) {
    w.b.env.ledger().with_mut(|l| l.sequence_number += ledgers);
}

/// XLM $0.25 → $0.19: health ≈ 1.07, auction opened.
fn crash(w: &World) {
    w.b.feed.set_price(&w.b.xlm, &0_1900000);
    w.engine.open(&w.shield.address);
}

#[test]
fn deposits_get_shares() {
    let w = setup();
    assert_eq!(w.vault.shares_of(&w.alice), 2_000 * ONE);
    assert_eq!(w.vault.shares_of(&w.bob), 1_000 * ONE);
    assert_eq!(w.vault.total_value(), 3_000 * ONE);
}

#[test]
fn vault_waits_for_its_minimum_fee() {
    let w = setup();
    crash(&w);
    assert_eq!(
        w.vault.try_rescue(&w.shield.address),
        Err(Ok(Error::FeeBelowVaultMin))
    );
    advance(&w, 20); // fee reaches 1 %
    let q = w.vault.rescue(&w.shield.address);
    assert_eq!(q.fee, 0_0100000);
}

#[test]
fn vault_rescues_with_no_signature_and_earns_the_fee() {
    let w = setup();
    crash(&w);
    advance(&w, 40); // fee 2 %

    // A keeper bot triggers it: nobody signs anything.
    w.b.env.set_auths(&[]);
    let q = w.vault.rescue(&w.shield.address);

    let h = w.engine.health(&w.shield.address);
    assert!(h.hf >= 1_2490000 && h.hf <= 1_2510000, "hf = {}", h.hf);
    let xlm = TokenClient::new(&w.b.env, &w.b.xlm);
    assert_eq!(xlm.balance(&w.vault.address), q.collateral_out);

    // Value went from 3,000 to 3,000 + fee earned (debt_repaid × 2 %).
    let earned = q.debt_repaid * q.fee / ONE;
    let value = w.vault.total_value();
    assert!((value - (3_000 * ONE + earned)).abs() <= 10, "value = {}", value);
    std::println!(
        "vault rescue: repaid={} out={} fee={} earned={} value={}",
        q.debt_repaid, q.collateral_out, q.fee, earned, value
    );
}

#[test]
fn withdraw_pays_a_fair_share_of_everything() {
    let w = setup();
    crash(&w);
    advance(&w, 40);
    let q = w.vault.rescue(&w.shield.address);

    let usdc = TokenClient::new(&w.b.env, &w.b.usdc);
    let xlm = TokenClient::new(&w.b.env, &w.b.xlm);
    let usdc_in_vault = usdc.balance(&w.vault.address);
    w.vault.withdraw(&w.alice, &(2_000 * ONE));
    // Alice owned 2/3 of the vault.
    assert_eq!(usdc.balance(&w.alice), usdc_in_vault * 2 / 3);
    assert_eq!(xlm.balance(&w.alice), q.collateral_out * 2 / 3);
    assert_eq!(w.vault.shares_of(&w.alice), 0);
    assert_eq!(
        w.vault.try_withdraw(&w.bob, &(1_001 * ONE)),
        Err(Ok(Error::NotEnoughShares))
    );
}

#[test]
fn late_depositor_does_not_take_earlier_fees() {
    let w = setup();
    crash(&w);
    advance(&w, 40);
    w.vault.rescue(&w.shield.address);
    let carol = Address::generate(&w.b.env);
    w.b.mint(&w.b.usdc, &carol, 1_000 * ONE);
    let shares = w.vault.deposit(&carol, &(1_000 * ONE));
    assert!(shares < 1_000 * ONE);
}

#[test]
fn vault_limits_hold() {
    let w = setup();
    crash(&w);
    advance(&w, 40);
    // Max 1 % of the vault per rescue: too large.
    let mut l = limits();
    l.max_share = 0_0100000;
    w.vault.set_limits(&l);
    assert_eq!(w.vault.try_rescue(&w.shield.address), Err(Ok(Error::TooLarge)));
}

#[test]
fn vault_does_not_catch_falling_knives() {
    let w = setup();
    // XLM collapses to $0.13: health ≈ 0.73, already liquidatable.
    w.b.feed.set_price(&w.b.xlm, &0_1300000);
    w.engine.open(&w.shield.address);
    advance(&w, 40);
    assert_eq!(w.vault.try_rescue(&w.shield.address), Err(Ok(Error::TooRisky)));
}

#[test]
fn vault_only_serves_shields_of_its_engine() {
    let w = setup();
    let other_engine = Address::generate(&w.b.env);
    let owner = Address::generate(&w.b.env);
    let stray = w.b.env.register(
        Shield,
        (
            owner,
            other_engine,
            w.b.pool.address.clone(),
            w.b.xlm.clone(),
            w.b.usdc.clone(),
        ),
    );
    assert_eq!(w.vault.try_rescue(&stray), Err(Ok(Error::WrongShield)));
}
