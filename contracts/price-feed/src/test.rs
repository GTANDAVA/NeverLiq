#![cfg(test)]
use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env};

#[test]
fn admin_sets_and_anyone_reads() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(PriceFeed, (admin, 7u32, 300u32));
    let feed = PriceFeedClient::new(&env, &id);
    let xlm = Address::generate(&env);

    assert_eq!(feed.lastprice(&Asset::Stellar(xlm.clone())), None);
    feed.set_price(&xlm, &0_2500000);
    assert_eq!(
        feed.lastprice(&Asset::Stellar(xlm)).unwrap().price,
        0_2500000
    );
    assert_eq!(feed.decimals(), 7);
}

#[test]
fn zero_price_refused() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(PriceFeed, (admin, 7u32, 300u32));
    let feed = PriceFeedClient::new(&env, &id);
    let xlm = Address::generate(&env);
    assert_eq!(feed.try_set_price(&xlm, &0), Err(Ok(Error::InvalidPrice)));
}

#[test]
fn stock_price_by_symbol() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(PriceFeed, (admin, 7u32, 300u32));
    let feed = PriceFeedClient::new(&env, &id);
    let nvda = Asset::Other(Symbol::new(&env, "NVDA"));

    assert_eq!(feed.lastprice(&nvda), None);
    feed.set_symbol_price(&Symbol::new(&env, "NVDA"), &181_2500000);
    assert_eq!(feed.lastprice(&nvda).unwrap().price, 181_2500000);
    assert_eq!(
        feed.try_set_symbol_price(&Symbol::new(&env, "NVDA"), &-1),
        Err(Ok(Error::InvalidPrice))
    );
}

#[test]
#[should_panic]
fn only_the_admin_sets_a_price() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let id = env.register(PriceFeed, (admin, 7u32, 300u32));
    PriceFeedClient::new(&env, &id).set_symbol_price(&Symbol::new(&env, "NVDA"), &1);
}
