//! Test kit: a real Blend v2 pool (XLM collateral, USDC debt) with a demo
//! price feed and a lender, inside the Soroban test environment.
//! Used only by the contracts' unit tests.

use price_feed::{PriceFeed, PriceFeedClient};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _},
    token::StellarAssetClient,
    vec, Address, BytesN, Env, String,
};

// Blend v2 compiled contracts (see vendor/blend/README.md).
pub mod b_pool {
    soroban_sdk::contractimport!(file = "../vendor/blend/pool.wasm");
}
pub mod b_factory {
    soroban_sdk::contractimport!(file = "../vendor/blend/pool_factory.wasm");
}
pub mod b_backstop {
    soroban_sdk::contractimport!(file = "../vendor/blend/backstop.wasm");
}
pub mod b_emitter {
    soroban_sdk::contractimport!(file = "../vendor/blend/emitter.wasm");
}
pub mod b_comet {
    soroban_sdk::contractimport!(file = "../vendor/blend/comet.wasm");
}

/// 1.0 with 7 decimals.
pub const ONE: i128 = 1_0000000;

pub struct BlendWorld<'a> {
    pub env: Env,
    pub admin: Address,
    pub pool: b_pool::Client<'a>,
    pub feed: PriceFeedClient<'a>,
    pub xlm: Address,
    pub usdc: Address,
}

impl<'a> BlendWorld<'a> {
    pub fn mint(&self, token: &Address, to: &Address, amount: i128) {
        StellarAssetClient::new(&self.env, token).mint(to, &amount);
    }
}

/// Collateral factor and liability factor used for both reserves (75%).
pub const FACTOR: u32 = 0_7500000;

fn reserve_config(index: u32) -> b_pool::ReserveConfig {
    b_pool::ReserveConfig {
        decimals: 7,
        c_factor: FACTOR,
        l_factor: FACTOR,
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

/// Deploys Blend (emitter, backstop, comet, factory) and one active pool:
/// reserve 0 = XLM at $0.25, reserve 1 = USDC at $1, 10,000 USDC supplied by a lender.
pub fn blend_world<'a>() -> BlendWorld<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();

    let admin = Address::generate(&env);
    let blnd = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();

    // Same recipe as blend-contract-sdk's BlendFixture.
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

    let feed_id = env.register(PriceFeed, (admin.clone(), 7u32, 300u32));
    let feed = PriceFeedClient::new(&env, &feed_id);
    feed.set_price(&xlm, &0_2500000);
    feed.set_price(&usdc, &ONE);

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

    env.cost_estimate().budget().reset_unlimited();
    BlendWorld {
        env,
        admin,
        pool,
        feed,
        xlm,
        usdc,
    }
}

// ---------------------------------------------------------------- EquitX

/// EquitX xAsset contract, the exact code live on mainnet (see vendor/equitx/README.md).
pub mod equitx {
    soroban_sdk::contractimport!(file = "../vendor/equitx/xasset.wasm");
}

use price_adapter::{Asset as PAsset, PriceAdapter, PriceAdapterClient, PriceData as PPriceData};
use soroban_sdk::{contract, contractimpl, Symbol};

/// Stand-in for Reflector inside tests: prices by symbol, 14 decimals.
#[contract]
pub struct MockReflector;

#[contractimpl]
impl MockReflector {
    pub fn set(env: Env, symbol: Symbol, price: i128) {
        let p = PPriceData { price, timestamp: env.ledger().timestamp() };
        env.storage().instance().set(&symbol, &p);
    }
    pub fn lastprice(env: Env, asset: PAsset) -> Option<PPriceData> {
        match asset {
            PAsset::Other(s) => env.storage().instance().get(&s),
            PAsset::Stellar(_) => None,
        }
    }
    pub fn decimals(_env: Env) -> u32 {
        14
    }
}

/// 1.0 with Reflector's 14 decimals.
pub const R14: i128 = 100_000_000_000_000;

pub struct EquitxWorld<'a> {
    pub env: Env,
    pub admin: Address,
    pub xlm: Address,
    /// The xBTC token, which is also the EquitX contract holding the CDPs.
    pub xbtc: equitx::Client<'a>,
    pub adapter: PriceAdapterClient<'a>,
    pub reflector: MockReflectorClient<'a>,
}

impl<'a> EquitxWorld<'a> {
    pub fn mint_xlm(&self, to: &Address, amount: i128) {
        StellarAssetClient::new(&self.env, &self.xlm).mint(to, &amount);
    }
}

/// EquitX xBTC (minimum collateral ratio 110 %, no interest) priced through
/// the NeverLiq price adapter: XLM $0.25, BTC $100,000.
pub fn equitx_world<'a>() -> EquitxWorld<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    let admin = Address::generate(&env);
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();

    let reflector = MockReflectorClient::new(&env, &env.register(MockReflector, ()));
    reflector.set(&Symbol::new(&env, "XLM"), &(R14 / 4));
    reflector.set(&Symbol::new(&env, "BTC"), &(100_000 * R14));
    let adapter = PriceAdapterClient::new(&env, &env.register(PriceAdapter, (admin.clone(), 900u64)));

    let xbtc_id = env.register(
        equitx::WASM,
        (
            admin.clone(),
            xlm.clone(),
            adapter.address.clone(),
            adapter.address.clone(),
            Symbol::new(&env, "BTC"),
            11_000u32,
            String::from_str(&env, "Bitcoin xAsset"),
            String::from_str(&env, "xBTC"),
            7u32,
            0u32,
        ),
    );
    let xbtc = equitx::Client::new(&env, &xbtc_id);

    adapter.set_route(&xlm, &reflector.address, &Symbol::new(&env, "XLM"), &ONE);
    adapter.set_route(&xbtc_id, &reflector.address, &Symbol::new(&env, "BTC"), &ONE);
    adapter.set_alias(&Symbol::new(&env, "XLM"), &xlm);
    adapter.set_alias(&Symbol::new(&env, "BTC"), &xbtc_id);

    EquitxWorld { env, admin, xlm, xbtc, adapter, reflector }
}
