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
