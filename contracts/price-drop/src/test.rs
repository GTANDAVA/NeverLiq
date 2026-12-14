#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    Address, Env, Symbol,
};

#[contract]
pub struct MockReflector;

#[contractimpl]
impl MockReflector {
    pub fn set(env: Env, symbol: Symbol, price: i128, timestamp: u64) {
        env.storage().instance().set(&symbol, &PriceData { price, timestamp });
    }
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Other(s) => env.storage().instance().get(&s),
            Asset::Stellar(_) => None,
        }
    }
    pub fn decimals(_env: Env) -> u32 {
        14
    }
}

const NOW: u64 = 1_000_000;

fn setup() -> (Env, PriceDropClient<'static>, MockReflectorClient<'static>) {
    let env = Env::default(); // no mocked signature: `drop` must need none
    env.ledger().set_timestamp(NOW);
    let reflector = MockReflectorClient::new(&env, &env.register(MockReflector, ()));
    let xlm = Symbol::new(&env, "XLM");
    reflector.set(&xlm, &12_000_000_000_000, &(NOW - 100));
    reflector.set(&Symbol::new(&env, "USDC"), &100_000_000_000_000, &(NOW - 100));
    let id = env.register(PriceDrop, (reflector.address.clone(), xlm, 2_400u32, 600u64));
    (env.clone(), PriceDropClient::new(&env, &id), reflector)
}

fn price(env: &Env, c: &PriceDropClient, symbol: &str) -> i128 {
    c.lastprice(&Asset::Other(Symbol::new(env, symbol))).unwrap().price
}

#[test]
fn live_price_passes_through() {
    let (env, c, _) = setup();
    let p = c.lastprice(&Asset::Other(Symbol::new(&env, "XLM"))).unwrap();
    assert_eq!(p, PriceData { price: 12_000_000_000_000, timestamp: NOW - 100 });
    assert_eq!(c.decimals(), 14);
    assert_eq!(c.until(), 0);
    assert_eq!(c.lastprice(&Asset::Other(Symbol::new(&env, "NOPE"))), None);
}

#[test]
fn anyone_drops_the_price_and_it_comes_back_alone() {
    let (env, c, _) = setup();
    assert_eq!(c.drop(), NOW + 600);
    assert_eq!(price(&env, &c, "XLM"), 9_120_000_000_000); // −24 %
    assert_eq!(price(&env, &c, "USDC"), 100_000_000_000_000); // the others do not move
    env.ledger().set_timestamp(NOW + 599);
    assert_eq!(price(&env, &c, "XLM"), 9_120_000_000_000);
    env.ledger().set_timestamp(NOW + 600);
    assert_eq!(price(&env, &c, "XLM"), 12_000_000_000_000);
    assert_eq!(c.until(), 0);
}

#[test]
fn a_running_drop_cannot_be_prolonged_or_made_deeper() {
    let (env, c, _) = setup();
    let end = c.drop();
    env.ledger().set_timestamp(NOW + 300);
    assert_eq!(c.drop(), end);
    assert_eq!(price(&env, &c, "XLM"), 9_120_000_000_000);
    env.ledger().set_timestamp(NOW + 600);
    assert_eq!(c.drop(), NOW + 1_200); // over: the next visitor can start one
}

#[test]
fn a_stopped_reflector_is_not_hidden() {
    let (env, c, reflector) = setup();
    reflector.set(&Symbol::new(&env, "XLM"), &12_000_000_000_000, &(NOW - 5_000));
    c.drop();
    // The old timestamp is passed on: the adapter refuses it.
    assert_eq!(c.lastprice(&Asset::Other(Symbol::new(&env, "XLM"))).unwrap().timestamp, NOW - 5_000);
}

#[test]
#[should_panic]
fn refuses_a_drop_too_deep() {
    let env = Env::default();
    let a = Address::generate(&env);
    env.register(PriceDrop, (a, Symbol::new(&env, "XLM"), 5_001u32, 600u64));
}
