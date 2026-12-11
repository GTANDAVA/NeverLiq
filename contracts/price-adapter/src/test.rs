#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    Address, Env, Symbol,
};

/// Stand-in for Reflector: 14 decimals, prices by symbol.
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

struct W {
    env: Env,
    adapter: PriceAdapterClient<'static>,
    reflector: MockReflectorClient<'static>,
    xlm: Address,
    cetes: Address,
}

fn setup() -> W {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);
    let admin = Address::generate(&env);
    let reflector = MockReflectorClient::new(&env, &env.register(MockReflector, ()));
    let adapter = PriceAdapterClient::new(&env, &env.register(PriceAdapter, (admin, 900u64)));
    let xlm = Address::generate(&env);
    let cetes = Address::generate(&env);
    // XLM $0.1177, MXN $0.0504 (14 decimals).
    reflector.set(&Symbol::new(&env, "XLM"), &11_770_000_000_000, &999_900);
    reflector.set(&Symbol::new(&env, "MXN"), &5_045_000_000_000, &999_900);
    adapter.set_route(&xlm, &reflector.address, &Symbol::new(&env, "XLM"), &1_0000000);
    adapter.set_route(&cetes, &reflector.address, &Symbol::new(&env, "MXN"), &1_0000000);
    W { env, adapter, reflector, xlm, cetes }
}

#[test]
fn converts_reflector_prices_to_7_decimals() {
    let w = setup();
    let p = w.adapter.lastprice(&Asset::Stellar(w.xlm.clone())).unwrap();
    assert_eq!(p.price, 0_1177000);
    assert_eq!(p.timestamp, 999_900);
    let c = w.adapter.lastprice(&Asset::Stellar(w.cetes.clone())).unwrap();
    assert_eq!(c.price, 0_0504500);
    assert_eq!(w.adapter.decimals(), 7);
}

#[test]
fn factor_scales_the_price() {
    let w = setup();
    // A CETES token worth 1.05 peso.
    w.adapter.set_route(&w.cetes, &w.reflector.address, &Symbol::new(&w.env, "MXN"), &1_0500000);
    let c = w.adapter.lastprice(&Asset::Stellar(w.cetes.clone())).unwrap();
    assert_eq!(c.price, 0_0529725);
}

#[test]
fn demo_shock_lowers_the_price_and_can_be_removed() {
    let w = setup();
    w.adapter.set_shock(&w.xlm, &2_400);
    let p = w.adapter.lastprice(&Asset::Stellar(w.xlm.clone())).unwrap();
    assert_eq!(p.price, 0_0894520);
    assert_eq!(w.adapter.reflector_price(&w.xlm).unwrap().price, 0_1177000);
    w.adapter.set_shock(&w.xlm, &0);
    assert_eq!(w.adapter.lastprice(&Asset::Stellar(w.xlm.clone())).unwrap().price, 0_1177000);
    assert_eq!(w.adapter.try_set_shock(&w.xlm, &9_001), Err(Ok(Error::ShockTooLarge)));
}

#[test]
fn stale_or_unknown_prices_are_refused() {
    let w = setup();
    w.env.ledger().set_timestamp(999_900 + 901);
    assert_eq!(w.adapter.lastprice(&Asset::Stellar(w.xlm.clone())), None);
    let unknown = Address::generate(&w.env);
    assert_eq!(w.adapter.lastprice(&Asset::Stellar(unknown)), None);
    assert_eq!(w.adapter.lastprice(&Asset::Other(Symbol::new(&w.env, "XLM"))), None); // no alias set
}

#[test]
fn only_admin_changes_routes_and_shocks() {
    let w = setup();
    w.env.set_auths(&[]);
    assert!(w.adapter.try_set_shock(&w.xlm, &1_000).is_err());
    assert!(w
        .adapter
        .try_set_route(&w.xlm, &w.reflector.address, &Symbol::new(&w.env, "BTC"), &1_0000000)
        .is_err());
}

#[test]
fn symbol_alias_reads_the_same_price_and_shock() {
    let w = setup();
    let xlm_sym = Symbol::new(&w.env, "XLM");
    assert_eq!(w.adapter.lastprice(&Asset::Other(xlm_sym.clone())), None);
    w.adapter.set_alias(&xlm_sym, &w.xlm);
    assert_eq!(w.adapter.lastprice(&Asset::Other(xlm_sym.clone())).unwrap().price, 0_1177000);
    w.adapter.set_shock(&w.xlm, &2_400);
    assert_eq!(w.adapter.lastprice(&Asset::Other(xlm_sym)).unwrap().price, 0_0894520);
}
