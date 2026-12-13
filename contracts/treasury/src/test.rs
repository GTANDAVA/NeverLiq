#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    IntoVal,
};

fn setup<'a>() -> (Env, TreasuryClient<'a>, Address, Address) {
    let env = Env::default();
    let admin = Address::generate(&env);
    let treasury = TreasuryClient::new(&env, &env.register(Treasury, (admin.clone(),)));
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &token)
        .mock_all_auths()
        .mint(&treasury.address, &1_000);
    (env, treasury, admin, token)
}

fn withdraw_as(env: &Env, t: &TreasuryClient, who: &Address, token: &Address, to: &Address, amount: i128) -> bool {
    t.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: &t.address,
            fn_name: "withdraw",
            args: (token.clone(), to.clone(), amount).into_val(env),
            sub_invokes: &[],
        },
    }])
    .try_withdraw(token, to, &amount)
    .is_ok()
}

#[test]
fn only_the_admin_can_withdraw() {
    let (env, t, admin, token) = setup();
    let (thief, to) = (Address::generate(&env), Address::generate(&env));
    let balance = |a: &Address| TokenClient::new(&env, &token).balance(a);

    assert!(!withdraw_as(&env, &t, &thief, &token, &thief, 100));
    assert_eq!(balance(&t.address), 1_000);

    assert!(withdraw_as(&env, &t, &admin, &token, &to, 400));
    assert_eq!((balance(&t.address), balance(&to)), (600, 400));
}

#[test]
fn refuses_a_zero_or_negative_amount() {
    let (env, t, _, token) = setup();
    env.mock_all_auths();
    let to = Address::generate(&env);
    assert_eq!(t.try_withdraw(&token, &to, &0), Err(Ok(Error::InvalidAmount)));
    assert_eq!(t.try_withdraw(&token, &to, &-5), Err(Ok(Error::InvalidAmount)));
}
