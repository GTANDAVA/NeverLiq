#![cfg(test)]
//! Shield account tests against a real Blend v2 pool deployed in the test env.

extern crate std;

use super::*;
use price_feed::{PriceFeed, PriceFeedClient};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, String,
};

// Blend v2 compiled contracts (see vendor/blend/README.md).
mod b_pool {
    soroban_sdk::contractimport!(file = "../../vendor/blend/pool.wasm");
}
mod b_factory {
    soroban_sdk::contractimport!(file = "../../vendor/blend/pool_factory.wasm");
}
mod b_backstop {
    soroban_sdk::contractimport!(file = "../../vendor/blend/backstop.wasm");
}
mod b_emitter {
    soroban_sdk::contractimport!(file = "../../vendor/blend/emitter.wasm");
}
mod b_comet {
    soroban_sdk::contractimport!(file = "../../vendor/blend/comet.wasm");
}

const ONE: i128 = 1_0000000; // 7 decimals

struct World<'a> {
    env: Env,
    pool: b_pool::Client<'a>,
    feed: PriceFeedClient<'a>,
    xlm: Address,
    usdc: Address,
    owner: Address,
    engine: Address,
    shield: ShieldClient<'a>,
}

fn reserve_config(index: u32) -> b_pool::ReserveConfig {
    b_pool::ReserveConfig {
        decimals: 7,
        c_factor: 0_7500000,
        l_factor: 0_7500000,
        util: 0_7500000,
        max_util: 0_9500000,
        r_base: 0_0100000,
        r_one: 0_0500000,
        r_two: 0_5000000,
        r_three: 1_5000000,
        reactivity: 0_0000020,
        index,
        supply_cap: 100_000_000 * ONE,
        enabled: true,
    }
}

/// Deploys Blend (emitter, backstop, comet, factory), one pool with
/// XLM (collateral) and USDC (debt), a lender, and one Shield account.
fn setup<'a>() -> World<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();

    let admin = Address::generate(&env);
    let blnd = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();

    // --- Blend core (same recipe as blend-contract-sdk's BlendFixture) ---
    let emitter = env.register(b_emitter::WASM, ());
    let backstop = Address::generate(&env);
    let factory = Address::generate(&env);
    let comet = env.register(b_comet::WASM, ());
    StellarAssetClient::new(&env, &blnd).mint(&admin, &(1_000 * ONE * 2001));
    StellarAssetClient::new(&env, &usdc).mint(&admin, &(25 * ONE * 2001));
    let comet_client = b_comet::Client::new(&env, &comet);
    comet_client.init(
        &admin,
        &vec![&env, blnd.clone(), usdc.clone()],
        &vec![&env, 0_8000000, 0_2000000],
        &vec![&env, 1_000 * ONE, 25 * ONE],
        &0_0030000,
    );
    comet_client.join_pool(
        &(199_900 * ONE),
        &vec![&env, 1_000 * ONE * 2000, 25 * ONE * 2000],
        &admin,
    );
    StellarAssetClient::new(&env, &blnd).set_admin(&emitter);
    b_emitter::Client::new(&env, &emitter).initialize(&blnd, &backstop, &comet);
    env.register_at(
        &backstop,
        b_backstop::WASM,
        (
            comet.clone(),
            emitter.clone(),
            blnd.clone(),
            usdc.clone(),
            factory.clone(),
            soroban_sdk::Vec::<(Address, i128)>::new(&env),
        ),
    );
    let pool_hash = env.deployer().upload_contract_wasm(b_pool::WASM);
    env.register_at(
        &factory,
        b_factory::WASM,
        (b_factory::PoolInitMeta {
            backstop: backstop.clone(),
            blnd_id: blnd.clone(),
            pool_hash,
        },),
    );

    // --- price feed: XLM $0.25, USDC $1 ---
    let feed_id = env.register(PriceFeed, (admin.clone(), 7u32, 300u32));
    let feed = PriceFeedClient::new(&env, &feed_id);
    feed.set_price(&xlm, &0_2500000);
    feed.set_price(&usdc, &ONE);

    // --- the pool ---
    let pool_id = b_factory::Client::new(&env, &factory).deploy(
        &admin,
        &String::from_str(&env, "NeverLiq demo"),
        &BytesN::<32>::random(&env),
        &feed_id,
        &0_1000000,
        &4,
        &ONE,
    );
    let pool = b_pool::Client::new(&env, &pool_id);
    pool.queue_set_reserve(&xlm, &reserve_config(0));
    pool.set_reserve(&xlm);
    pool.queue_set_reserve(&usdc, &reserve_config(1));
    pool.set_reserve(&usdc);
    b_backstop::Client::new(&env, &backstop).deposit(&admin, &pool_id, &(50_000 * ONE));
    pool.set_status(&3);
    pool.update_status();

    // --- a lender brings 10,000 USDC of liquidity ---
    let lender = Address::generate(&env);
    StellarAssetClient::new(&env, &usdc).mint(&lender, &(10_000 * ONE));
    pool.submit(
        &lender,
        &lender,
        &lender,
        &vec![
            &env,
            b_pool::Request {
                address: usdc.clone(),
                amount: 10_000 * ONE,
                request_type: 0, // supply
            },
        ],
    );

    // --- the borrower's Shield account ---
    let owner = Address::generate(&env);
    let engine = Address::generate(&env);
    StellarAssetClient::new(&env, &xlm).mint(&owner, &(10_000 * ONE));
    let shield_id = env.register(
        Shield,
        (
            owner.clone(),
            engine.clone(),
            pool_id.clone(),
            xlm.clone(),
            usdc.clone(),
        ),
    );
    let shield = ShieldClient::new(&env, &shield_id);

    env.cost_estimate().budget().reset_unlimited();
    World {
        env,
        pool,
        feed,
        xlm,
        usdc,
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

    // The position lives under the Shield account on Blend.
    assert!(collateral_of(&w) > 0);
    assert!(debt_of(&w) > 0);
    // The borrowed USDC reached the owner, the Shield keeps nothing.
    let usdc = TokenClient::new(&w.env, &w.usdc);
    assert_eq!(usdc.balance(&w.owner), 1_000 * ONE);
    assert_eq!(usdc.balance(&w.shield.address), 0);
    assert_eq!(TokenClient::new(&w.env, &w.xlm).balance(&w.owner), 0);
    // Same view as asking the pool directly.
    let direct = w.pool.get_positions(&w.shield.address);
    assert_eq!(direct.liabilities.get(1), w.shield.positions().liabilities.get(1));
}

#[test]
fn rescue_after_a_price_drop() {
    let w = setup();
    open_position(&w);

    // XLM falls from $0.25 to $0.19: the position gets close to liquidation.
    w.feed.set_price(&w.xlm, &0_1900000);

    // A rescuer pays 300 USDC of debt and takes back 300 USDC worth of XLM
    // plus a 3% fee: 300 * 1.03 / 0.19 = 1,626.3157894 XLM.
    let rescuer = Address::generate(&w.env);
    StellarAssetClient::new(&w.env, &w.usdc).mint(&rescuer, &(300 * ONE));
    let debt_before = debt_of(&w);
    let coll_before = collateral_of(&w);
    let collateral_out = 1_626_3157894;

    w.shield.rescue(&rescuer, &(300 * ONE), &collateral_out);

    // The engine and the rescuer signed; the owner did not have to.
    let signers: std::vec::Vec<Address> = w.env.auths().iter().map(|a| a.0.clone()).collect();
    assert!(signers.contains(&w.engine));
    assert!(signers.contains(&rescuer));
    assert!(!signers.contains(&w.owner));

    assert!(debt_of(&w) < debt_before);
    assert!(collateral_of(&w) < coll_before);
    assert_eq!(TokenClient::new(&w.env, &w.xlm).balance(&rescuer), collateral_out);
    assert_eq!(TokenClient::new(&w.env, &w.usdc).balance(&rescuer), 0);
}

#[test]
fn blend_refuses_a_rescue_that_takes_too_much_collateral() {
    let w = setup();
    open_position(&w);
    w.feed.set_price(&w.xlm, &0_1900000);

    // Repay 100 USDC but grab 5,000 XLM: the position would fall under the
    // liquidation line, so Blend rejects the whole transaction.
    let rescuer = Address::generate(&w.env);
    StellarAssetClient::new(&w.env, &w.usdc).mint(&rescuer, &(100 * ONE));
    let res = w.shield.try_rescue(&rescuer, &(100 * ONE), &(5_000 * ONE));
    assert!(res.is_err());
    assert_eq!(TokenClient::new(&w.env, &w.usdc).balance(&rescuer), 100 * ONE);
}

#[test]
fn repay_more_than_owed_returns_the_change() {
    let w = setup();
    open_position(&w);
    StellarAssetClient::new(&w.env, &w.usdc).mint(&w.owner, &(500 * ONE));
    // Owner holds 1,500 USDC and repays all of it; debt is ~1,000.
    w.shield.repay(&(1_500 * ONE));
    assert_eq!(debt_of(&w), 0);
    let left = TokenClient::new(&w.env, &w.usdc).balance(&w.owner);
    assert!(left >= 499 * ONE && left <= 500 * ONE);
    assert_eq!(TokenClient::new(&w.env, &w.usdc).balance(&w.shield.address), 0);
}

#[test]
fn borrow_needs_the_owner() {
    let w = setup();
    open_position(&w);
    w.shield.borrow(&(10 * ONE));
    assert_eq!(w.env.auths()[0].0, w.owner);
}

#[test]
fn owner_can_change_engine() {
    let w = setup();
    let new_engine = Address::generate(&w.env);
    w.shield.set_engine(&new_engine);
    assert_eq!(w.env.auths()[0].0, w.owner);
    assert_eq!(w.shield.config().engine, new_engine);
}

#[test]
fn zero_amounts_refused() {
    let w = setup();
    assert_eq!(w.shield.try_borrow(&0), Err(Ok(Error::InvalidAmount)));
    let r = Address::generate(&w.env);
    assert_eq!(w.shield.try_rescue(&r, &0, &1), Err(Ok(Error::InvalidAmount)));
}
