#![cfg(test)]
//! Rescue Pledge tests: the real Trustless Work escrow code (fetched from
//! testnet, see vendor/trustless-work/README.md), a real Blend v2 pool, the
//! real engine and Shield.

extern crate std;

use super::*;
use engine::{Engine, EngineClient as TestEngineClient, Settings};
use shield::{Shield, ShieldClient as TestShieldClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::TokenClient,
    vec, Address, String,
};
use testkit::{blend_world, BlendWorld, ONE};

mod tw {
    soroban_sdk::contractimport!(file = "../../vendor/trustless-work/escrow.wasm");
}

struct World<'a> {
    b: BlendWorld<'a>,
    engine: TestEngineClient<'a>,
    shield: TestShieldClient<'a>,
    desk: PledgeDeskClient<'a>,
    backer: Address,
    tw_fee_to: Address,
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
    let engine = TestEngineClient::new(&b.env, &b.env.register(Engine, (b.admin.clone(), settings, b.env.register(treasury::Treasury, (b.admin.clone(),)))));
    let owner = Address::generate(&b.env);
    b.mint(&b.xlm, &owner, 10_000 * ONE);
    let shield = TestShieldClient::new(
        &b.env,
        &b.env.register(
            Shield,
            (owner, engine.address.clone(), b.pool.address.clone(), b.xlm.clone(), b.usdc.clone()),
        ),
    );
    shield.deposit_collateral(&(10_000 * ONE));
    shield.borrow(&(1_000 * ONE));

    let tw_fee_to = Address::generate(&b.env);
    let desk = PledgeDeskClient::new(
        &b.env,
        &b.env.register(
            PledgeDesk,
            (b.admin.clone(), engine.address.clone(), b.usdc.clone(), tw_fee_to.clone()),
        ),
    );
    let backer = Address::generate(&b.env);
    b.mint(&b.usdc, &backer, 1_000 * ONE);
    World { b, engine, shield, desk, backer, tw_fee_to }
}

fn escrow_props(w: &World, amount: i128, receiver: &Address) -> tw::Escrow {
    let env = &w.b.env;
    let s = |t: &str| String::from_str(env, t);
    let me = w.desk.address.clone();
    tw::Escrow {
        engagement_id: s("neverliq-pledge-1"),
        title: s("NeverLiq rescue pledge"),
        description: s("USDC kept ready to rescue a NeverLiq loan"),
        amount,
        platform_fee: 0,
        receiver_memo: 0,
        roles: tw::Roles {
            approver: me.clone(),
            service_provider: w.backer.clone(),
            platform: w.b.admin.clone(),
            release_signer: me.clone(),
            dispute_resolver: me.clone(),
            receiver: receiver.clone(),
        },
        milestones: vec![
            env,
            tw::Milestone {
                description: s("Rescue a NeverLiq loan"),
                status: s("standing by"),
                evidence: s(""),
                approved: false,
            },
        ],
        flags: tw::Flags { disputed: false, released: false, resolved: false },
        trustline: tw::Trustline { address: w.b.usdc.clone() },
    }
}

/// The backer opens and funds a Trustless Work escrow (500 USDC).
fn funded_escrow<'a>(w: &World<'a>, receiver: &Address) -> tw::Client<'a> {
    let env = &w.b.env;
    let esc = tw::Client::new(env, &env.register(tw::WASM, ()));
    let props = escrow_props(w, 500 * ONE, receiver);
    esc.initialize_escrow(&props);
    esc.fund_escrow(&w.backer, &props, &(500 * ONE));
    esc
}

fn crash_and_open(w: &World) {
    w.b.feed.set_price(&w.b.xlm, &0_1900000); // XLM -24 %
    w.engine.open(&w.shield.address);
}

fn advance(w: &World, ledgers: u32) {
    w.b.env.ledger().with_mut(|l| l.sequence_number += ledgers);
}

#[test]
fn pledge_rescues_a_loan_and_pays_the_backer() {
    let w = setup();
    let esc = funded_escrow(&w, &w.desk.address);
    w.desk.register(&esc.address, &0_0050000); // from 0.5 %
    assert_eq!(w.desk.open().len(), 1);
    assert_eq!(w.desk.capacity(&esc.address), 500 * ONE * 9970 / 10_000);

    crash_and_open(&w);
    advance(&w, 5); // fee 0.25 %: below the backer's minimum
    assert_eq!(w.desk.try_rescue(&esc.address, &w.shield.address), Err(Ok(Error::FeeBelowPledgeMin)));
    advance(&w, 5); // fee 0.5 %
    let done = w.desk.rescue(&esc.address, &w.shield.address);
    assert_eq!(done.fee, 0_0050000);

    // The loan is safe again.
    let hf = w.engine.health(&w.shield.address).hf;
    assert!(hf >= 1_2400000 && hf <= 1_2600000, "hf {}", hf);

    // The backer got the collateral (debt × 1.005) and the unused USDC;
    // Trustless Work got 0.3 % of the release; nothing stays in the desk.
    let usdc = TokenClient::new(&w.b.env, &w.b.usdc);
    let xlm = TokenClient::new(&w.b.env, &w.b.xlm);
    assert_eq!(xlm.balance(&w.backer), done.collateral_out);
    assert_eq!(usdc.balance(&w.tw_fee_to), 500 * ONE * 30 / 10_000);
    assert_eq!(usdc.balance(&w.backer), 500 * ONE * 9970 / 10_000 - done.debt_repaid + 500 * ONE);
    assert_eq!(usdc.balance(&w.desk.address), 0);
    assert_eq!(xlm.balance(&w.desk.address), 0);
    assert!(esc.get_escrow().flags.released);
    assert_eq!(w.desk.open().len(), 0);
    assert_eq!(w.desk.try_rescue(&esc.address, &w.shield.address), Err(Ok(Error::UnknownPledge)));
}

#[test]
fn backer_can_take_the_pledge_back() {
    let w = setup();
    let esc = funded_escrow(&w, &w.desk.address);
    w.desk.register(&esc.address, &0_0050000);
    let refunded = w.desk.cancel(&esc.address);
    assert_eq!(refunded, 500 * ONE * 9970 / 10_000);
    let usdc = TokenClient::new(&w.b.env, &w.b.usdc);
    assert_eq!(usdc.balance(&w.backer), 500 * ONE + refunded);
    assert!(esc.get_escrow().flags.resolved);
    assert_eq!(w.desk.open().len(), 0);
}

#[test]
fn escrow_the_backer_could_redirect_is_refused() {
    let w = setup();
    // Receiver = the backer: the money is not locked for rescues.
    let esc = funded_escrow(&w, &w.backer);
    assert_eq!(w.desk.try_register(&esc.address, &0_0050000), Err(Ok(Error::WrongEscrow)));
}

#[test]
fn unfunded_escrow_is_refused() {
    let w = setup();
    let env = &w.b.env;
    let esc = tw::Client::new(env, &env.register(tw::WASM, ()));
    esc.initialize_escrow(&escrow_props(&w, 500 * ONE, &w.desk.address));
    assert_eq!(w.desk.try_register(&esc.address, &0_0050000), Err(Ok(Error::NotFunded)));
}

#[test]
fn healthy_loan_cannot_use_a_pledge() {
    let w = setup();
    let esc = funded_escrow(&w, &w.desk.address);
    w.desk.register(&esc.address, &0);
    assert!(w.desk.try_rescue(&esc.address, &w.shield.address).is_err());
    assert_eq!(TokenClient::new(&w.b.env, &w.b.usdc).balance(&esc.address), 500 * ONE);
}
