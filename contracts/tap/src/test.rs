use super::*;
use soroban_sdk::{testutils::Address as _, token::StellarAssetClient, Address, Env};

fn setup(env: &Env, funded: i128) -> (TapClient<'_>, TokenClient<'_>) {
    env.mock_all_auths();
    let issuer = Address::generate(env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let tap_id = env.register(Tap, (sac.address(), 100i128));
    if funded > 0 {
        StellarAssetClient::new(env, &sac.address()).mint(&tap_id, &funded);
    }
    (TapClient::new(env, &tap_id), TokenClient::new(env, &sac.address()))
}

#[test]
fn drips_once_per_address() {
    let env = Env::default();
    let (tap, token) = setup(&env, 250);
    let alice = Address::generate(&env);
    assert_eq!(tap.drip(&alice), 100);
    assert_eq!(token.balance(&alice), 100);
    assert!(tap.claimed(&alice));
    assert_eq!(tap.try_drip(&alice), Err(Ok(Error::AlreadyClaimed)));
    let bob = Address::generate(&env);
    tap.drip(&bob);
    assert_eq!(token.balance(&tap.address), 50);
}

#[test]
fn says_when_empty() {
    let env = Env::default();
    let (tap, _) = setup(&env, 50);
    assert_eq!(tap.try_drip(&Address::generate(&env)), Err(Ok(Error::Empty)));
}

#[test]
#[should_panic]
fn refuses_a_zero_amount() {
    let env = Env::default();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    env.register(Tap, (sac.address(), 0i128));
}
