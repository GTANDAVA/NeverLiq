#!/usr/bin/env bash
# NeverLiq — full testnet deployment.
#
# Deploys, with the real Blend v2 contracts (vendor/blend):
#   test tokens USDC / BLND / CETES (issued by the admin account, testnet only),
#   Blend core (emitter, comet BLND:USDC, backstop, pool factory),
#   the price oracle: Reflector through the NeverLiq price adapter (default),
#     or the hand-set demo feed (ORACLE=demo),
#   pool A (XLM collateral, USDC debt) and pool B (CETES collateral, USDC debt),
#   pool C: EquitX xBTC (XLM collateral, xBTC debt, vendor/equitx), own price adapter,
#   the NeverLiq engine and Rescue Vault,
#   one Shield account per pool for the borrower, with an open loan (health 1.40).
#
# Roles (stellar CLI identities):
#   ADMIN    issues the test tokens, admin of everything
#   LENDER   supplies USDC to the pools, deposits in the vault, outside rescuer
#   BORROWER owns the Shield accounts
#
# Usage (Git Bash):
#   bash scripts/deploy-testnet.sh                       everything from scratch
#   REUSE_CORE=deployments/x.env bash scripts/...        keep tokens + Blend core
#   REUSE=deployments/x.env bash scripts/...             keep tokens, Blend, oracle, pools:
#                                                        redeploy NeverLiq, fresh loans
# Then: bash scripts/mainnet-like-pools.sh   pools A, B, C with the settings read on mainnet
# Addresses are saved as stellar CLI aliases (nl-*) and in deployments/testnet.env

set -euo pipefail
cd "$(dirname "$0")/.."

ADMIN=${ADMIN:-greg}
LENDER=${LENDER:-arbitre}
BORROWER=${BORROWER:-alice}
ORACLE=${ORACLE:-reflector}
NET="--network testnet"
OUT=deployments/testnet.env
mkdir -p deployments

# Reflector public oracles on testnet (developers.stellar.org, oracle providers).
REFLECTOR_CEX=CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63   # XLM, USDC, BTC...
REFLECTOR_FX=CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W    # MXN, EUR...

A_ADMIN=$(stellar keys address "$ADMIN")
A_LENDER=$(stellar keys address "$LENDER")
A_BORROWER=$(stellar keys address "$BORROWER")

log() { echo; echo "=== $*"; }
save() { echo "$1=$2" >> "$OUT"; echo "    $1=$2"; }
inv() { # inv <source> <contract> <fn> [args...]
  local src=$1 id=$2; shift 2
  stellar contract invoke --id "$id" --source-account "$src" $NET --send yes -- "$@"
}
view() { stellar contract invoke --id "$1" --source-account "$ADMIN" $NET --send no -- "${@:2}" 2>/dev/null; }
salt() { printf '%064x' "$1"; }
load() { # load <file> <KEY...>: read saved addresses of an earlier run
  local f=$1; shift
  for k in "$@"; do
    local v; v=$(grep -E "^$k=" "$f" | tail -1 | cut -d= -f2)
    [ -n "$v" ] || { echo "missing $k in $f"; exit 1; }
    printf -v "$k" '%s' "$v"; save "$k" "$v"
  done
}

[ -n "${REUSE:-}" ] && [ "$(realpath "$REUSE")" = "$(realpath "$OUT" 2>/dev/null || true)" ] && {
  cp "$REUSE" deployments/.reuse.env; REUSE=deployments/.reuse.env; }
[ -n "${REUSE_CORE:-}" ] && [ "$(realpath "$REUSE_CORE")" = "$(realpath "$OUT" 2>/dev/null || true)" ] && {
  cp "$REUSE_CORE" deployments/.reuse.env; REUSE_CORE=deployments/.reuse.env; }

: > "$OUT"
save ADMIN "$A_ADMIN"; save LENDER "$A_LENDER"; save BORROWER "$A_BORROWER"

log "Build NeverLiq contracts"
stellar contract build >/dev/null
W=target/wasm32v1-none/release
RUN=${RUN:-$(date +%s)}   # run-unique salts so a rerun deploys fresh contracts

CORE=(USDC BLND CETES XLM H_POOL BACKSTOP FACTORY EMITTER COMET)
if [ -n "${REUSE:-}" ]; then
  log "Reusing tokens, Blend, oracle and pools from $REUSE"
  load "$REUSE" "${CORE[@]}" ORACLE_ID POOL_A POOL_B
elif [ -n "${REUSE_CORE:-}" ]; then
  log "Reusing tokens and Blend core from $REUSE_CORE"
  load "$REUSE_CORE" "${CORE[@]}"
else
# ---------------------------------------------------------------- tokens
log "Test tokens (issuer: $ADMIN)"
token() { # token <CODE>
  local asset="$1:$A_ADMIN"
  stellar contract asset deploy --asset "$asset" --source-account "$ADMIN" $NET >/dev/null 2>&1 || true
  stellar contract id asset --asset "$asset" $NET
}
USDC=$(token USDC);  save USDC "$USDC"
BLND=$(token BLND);  save BLND "$BLND"
CETES=$(token CETES); save CETES "$CETES"
XLM=$(stellar contract id asset --asset native $NET); save XLM "$XLM"

log "Trustlines"
for who in "$LENDER" "$BORROWER"; do
  for code in USDC CETES; do
    stellar tx new change-trust --source-account "$who" --line "$code:$A_ADMIN" $NET >/dev/null 2>&1 || true
  done
done

# ---------------------------------------------------------------- upload wasm
log "Upload WASM"
up() { stellar contract upload --wasm "$1" --source-account "$ADMIN" $NET 2>/dev/null | tail -1; }
H_POOL=$(up vendor/blend/pool.wasm);            save H_POOL "$H_POOL"
H_FACTORY=$(up vendor/blend/pool_factory.wasm); save H_FACTORY "$H_FACTORY"
H_BACKSTOP=$(up vendor/blend/backstop.wasm);    save H_BACKSTOP "$H_BACKSTOP"
H_EMITTER=$(up vendor/blend/emitter.wasm);      save H_EMITTER "$H_EMITTER"
H_COMET=$(up vendor/blend/comet.wasm);          save H_COMET "$H_COMET"
W=target/wasm32v1-none/release

# Run-unique salts so a rerun deploys fresh contracts.
RUN=${RUN:-$(date +%s)}
S_BACKSTOP=$(salt $((RUN * 10 + 1)))
S_FACTORY=$(salt $((RUN * 10 + 2)))

# ---------------------------------------------------------------- Blend core
log "Blend core"
BACKSTOP=$(stellar contract id wasm --salt "$S_BACKSTOP" --source-account "$ADMIN" $NET)
FACTORY=$(stellar contract id wasm --salt "$S_FACTORY" --source-account "$ADMIN" $NET)
save BACKSTOP "$BACKSTOP"; save FACTORY "$FACTORY"

EMITTER=$(stellar contract deploy --wasm-hash "$H_EMITTER" --source-account "$ADMIN" $NET --alias nl-emitter 2>/dev/null | tail -1)
save EMITTER "$EMITTER"
COMET=$(stellar contract deploy --wasm-hash "$H_COMET" --source-account "$ADMIN" $NET --alias nl-comet 2>/dev/null | tail -1)
save COMET "$COMET"

inv "$ADMIN" "$COMET" init --controller "$A_ADMIN" \
  --tokens "[\"$BLND\",\"$USDC\"]" --weights '["8000000","2000000"]' \
  --balances '["10000000000","250000000"]' --swap_fee 30000 >/dev/null
inv "$ADMIN" "$COMET" join_pool --pool_amount_out 1999000000000 \
  --max_amounts_in '["20000000000000","500000000000"]' --user "$A_ADMIN" >/dev/null

inv "$ADMIN" "$BLND" set_admin --new_admin "$EMITTER" >/dev/null
inv "$ADMIN" "$EMITTER" initialize --blnd_token "$BLND" --backstop "$BACKSTOP" --backstop_token "$COMET" >/dev/null

stellar contract deploy --wasm-hash "$H_BACKSTOP" --salt "$S_BACKSTOP" --source-account "$ADMIN" $NET --alias nl-backstop -- \
  --backstop_token "$COMET" --emitter "$EMITTER" --blnd_token "$BLND" --usdc_token "$USDC" \
  --pool_factory "$FACTORY" --drop_list '[]' >/dev/null 2>&1
stellar contract deploy --wasm-hash "$H_FACTORY" --salt "$S_FACTORY" --source-account "$ADMIN" $NET --alias nl-pool-factory -- \
  --pool_init_meta "{\"backstop\":\"$BACKSTOP\",\"blnd_id\":\"$BLND\",\"pool_hash\":\"$H_POOL\"}" >/dev/null 2>&1
fi

# ---------------------------------------------------------------- oracle
if [ -z "${REUSE:-}" ]; then
  if [ "$ORACLE" = "reflector" ]; then
    log "Price adapter: Reflector testnet prices (XLM, USDC, MXN for CETES)"
    ORACLE_ID=$(stellar contract deploy --wasm $W/price_adapter.wasm --source-account "$ADMIN" $NET --alias nl-price-adapter -- \
      --admin "$A_ADMIN" --max_age 900 2>/dev/null | tail -1)
    inv "$ADMIN" "$ORACLE_ID" set_route --asset "$XLM"   --oracle "$REFLECTOR_CEX" --symbol XLM  --factor 10000000 >/dev/null 2>&1
    inv "$ADMIN" "$ORACLE_ID" set_route --asset "$USDC"  --oracle "$REFLECTOR_CEX" --symbol USDC --factor 10000000 >/dev/null 2>&1
    # A real CETES token is worth ~1.2 pesos (accrued interest; checked against mainnet, Dec 2026).
    inv "$ADMIN" "$ORACLE_ID" set_route --asset "$CETES" --oracle "$REFLECTOR_FX"  --symbol MXN  --factor 12000000 >/dev/null 2>&1
  else
    log "Demo price feed (SEP-40, prices set by hand)"
    ORACLE_ID=$(stellar contract deploy --wasm $W/price_feed.wasm --source-account "$ADMIN" $NET --alias nl-price-feed -- \
      --admin "$A_ADMIN" --decimals 7 --resolution 300 2>/dev/null | tail -1)
    inv "$ADMIN" "$ORACLE_ID" set_price --asset "$XLM"   --price 2500000  >/dev/null 2>&1   # $0.25
    inv "$ADMIN" "$ORACLE_ID" set_price --asset "$USDC"  --price 10000000 >/dev/null 2>&1   # $1.00
    inv "$ADMIN" "$ORACLE_ID" set_price --asset "$CETES" --price 550000   >/dev/null 2>&1   # $0.055
  fi
  save ORACLE_ID "$ORACLE_ID"
fi
ORACLE_KIND=$(view "$ORACLE_ID" max_age >/dev/null && echo reflector || echo demo)
save ORACLE_KIND "$ORACLE_KIND"
if [ "$ORACLE_KIND" = "reflector" ]; then   # remove any demo shock left from an earlier demo
  for a in "$XLM" "$CETES"; do inv "$ADMIN" "$ORACLE_ID" set_shock --asset "$a" --bps 0 >/dev/null 2>&1; done
else
  inv "$ADMIN" "$ORACLE_ID" set_price --asset "$XLM"   --price 2500000 >/dev/null 2>&1
  inv "$ADMIN" "$ORACLE_ID" set_price --asset "$CETES" --price 550000  >/dev/null 2>&1
fi

# ---------------------------------------------------------------- pools
if [ -z "${REUSE:-}" ]; then
reserve() { # reserve <index>
  echo "{\"c_factor\":7500000,\"decimals\":7,\"enabled\":true,\"index\":$1,\"l_factor\":7500000,\"max_util\":9500000,\"r_base\":100000,\"r_one\":500000,\"r_three\":15000000,\"r_two\":5000000,\"reactivity\":20,\"supply_cap\":\"1000000000000000\",\"util\":7500000}"
}
pool() { # pool <name> <salt-n> <collateral>
  local id
  id=$(inv "$ADMIN" "$FACTORY" deploy --admin "$A_ADMIN" --name "$1" --salt "$(salt $((RUN * 10 + $2)))" \
       --oracle "$ORACLE_ID" --backstop_take_rate 1000000 --max_positions 4 --min_collateral 10000000 2>/dev/null | tr -d '"')
  inv "$ADMIN" "$id" queue_set_reserve --asset "$3"    --metadata "$(reserve 0)" >/dev/null 2>&1
  inv "$ADMIN" "$id" set_reserve --asset "$3" >/dev/null 2>&1
  inv "$ADMIN" "$id" queue_set_reserve --asset "$USDC" --metadata "$(reserve 1)" >/dev/null 2>&1
  inv "$ADMIN" "$id" set_reserve --asset "$USDC" >/dev/null 2>&1
  inv "$ADMIN" "$BACKSTOP" deposit --from "$A_ADMIN" --pool_address "$id" --amount 500000000000 >/dev/null 2>&1
  inv "$ADMIN" "$id" set_status --pool_status 3 >/dev/null 2>&1
  inv "$ADMIN" "$id" update_status >/dev/null 2>&1
  echo "$id"
}
log "Pool A: XLM -> USDC"
POOL_A=$(pool "NeverLiq A XLM-USDC" 3 "$XLM"); save POOL_A "$POOL_A"
log "Pool B: CETES -> USDC"
POOL_B=$(pool "NeverLiq B CETES-USDC" 4 "$CETES"); save POOL_B "$POOL_B"

log "Lender: 10,000 USDC in each pool"
inv "$ADMIN" "$USDC" mint --to "$A_LENDER" --amount 300000000000 >/dev/null 2>&1   # 30,000 USDC
for p in "$POOL_A" "$POOL_B"; do
  inv "$LENDER" "$p" submit --from "$A_LENDER" --spender "$A_LENDER" --to "$A_LENDER" \
    --requests "[{\"address\":\"$USDC\",\"amount\":\"100000000000\",\"request_type\":0}]" >/dev/null 2>&1
done
fi

# ---------------------------------------------------------------- NeverLiq
log "NeverLiq treasury (receives the 0.25 % protocol fee) and engine"
TREASURY=$(stellar contract deploy --wasm $W/treasury.wasm --source-account "$ADMIN" $NET --alias nl-treasury -- \
  --admin "$A_ADMIN" 2>/dev/null | tail -1)
save TREASURY "$TREASURY"
ENGINE=$(stellar contract deploy --wasm $W/engine.wasm --source-account "$ADMIN" $NET --alias nl-engine -- \
  --admin "$A_ADMIN" --treasury "$TREASURY" \
  --settings '{"cap_share":"5000000","fee_step":"10000","max_fee":"500000","target_hf":"12500000","trigger_hf":"11000000"}' \
  2>/dev/null | tail -1)
save ENGINE "$ENGINE"

log "Rescue Vault (+3,000 USDC from the lender)"
VAULT=$(stellar contract deploy --wasm $W/vault.wasm --source-account "$ADMIN" $NET --alias nl-vault -- \
  --admin "$A_ADMIN" --engine "$ENGINE" --usdc "$USDC" --oracle "$ORACLE_ID" \
  --limits '{"max_share":"5000000","min_fee":"200000","min_hf":"10000000"}' 2>/dev/null | tail -1)
save VAULT "$VAULT"
inv "$LENDER" "$VAULT" deposit --from "$A_LENDER" --amount 30000000000 >/dev/null 2>&1

# Rescue Pledges: backers' USDC held in Trustless Work escrows (scripts/pledge-demo.sh).
# TW_FEE_TO receives Trustless Work's 0.3 % on testnet (set it to Trustless Work's
# own fee address for real use).
log "Pledge desk (Trustless Work escrows)"
PLEDGE_DESK=$(stellar contract deploy --wasm $W/pledge.wasm --source-account "$ADMIN" $NET --alias nl-pledge -- \
  --admin "$A_ADMIN" --engine "$ENGINE" --usdc "$USDC" --trustless_work_fee_to "${TW_FEE_TO:-$A_ADMIN}" 2>/dev/null | tail -1)
save PLEDGE_DESK "$PLEDGE_DESK"

log "Shield accounts of the borrower"
H_SHIELD=$(stellar contract upload --wasm $W/shield.wasm --source-account "$ADMIN" $NET 2>/dev/null | tail -1)
save H_SHIELD "$H_SHIELD"   # the web app deploys new Shields from this hash
SHIELD_A=$(stellar contract deploy --wasm $W/shield.wasm --source-account "$ADMIN" $NET --alias nl-shield-a -- \
  --owner "$A_BORROWER" --engine "$ENGINE" --pool "$POOL_A" --collateral "$XLM" --debt "$USDC" 2>/dev/null | tail -1)
save SHIELD_A "$SHIELD_A"
SHIELD_B=$(stellar contract deploy --wasm $W/shield.wasm --source-account "$ADMIN" $NET --alias nl-shield-b -- \
  --owner "$A_BORROWER" --engine "$ENGINE" --pool "$POOL_B" --collateral "$CETES" --debt "$USDC" 2>/dev/null | tail -1)
save SHIELD_B "$SHIELD_B"

# Borrow so that health = 1.40 at live prices:
#   health = collateral x price x c_factor / (debt / l_factor)  =>  debt = value x 0.75 x 0.75 / 1.40
price() { view "$ORACLE_ID" lastprice --asset "{\"Stellar\":\"$1\"}" | grep -oE '"price":"[0-9]+' | grep -oE '[0-9]+$'; }
P_USDC=$(price "$USDC")
loan() { # loan <shield> <collateral token> <amount>
  local p debt
  p=$(price "$2")
  debt=$(awk -v a="$3" -v p="$p" -v u="$P_USDC" 'BEGIN { printf "%d", a * p / u * 0.75 * 0.75 / 1.40 }')
  echo "    collateral $(awk -v a="$3" 'BEGIN{print a/1e7}') at \$$(awk -v p="$p" 'BEGIN{print p/1e7}') -> borrow $(awk -v d="$debt" 'BEGIN{print d/1e7}') USDC"
  inv "$BORROWER" "$1" deposit_collateral --amount "$3" >/dev/null 2>&1
  inv "$BORROWER" "$1" borrow --amount "$debt" >/dev/null 2>&1
}
log "Loans (health 1.40 at live prices)"
loan "$SHIELD_A" "$XLM" 40000000000                                                # 4,000 XLM
inv "$ADMIN" "$CETES" mint --to "$A_BORROWER" --amount 200000000000 >/dev/null 2>&1
loan "$SHIELD_B" "$CETES" 200000000000                                             # 20,000 CETES

# ---------------------------------------------------------------- pool C: EquitX xBTC
# EquitX xAsset contract, unchanged mainnet code (vendor/equitx). It reads XLM
# and BTC by symbol: its own price adapter answers them from Reflector, with
# the same demo shock switch as pools A and B.
log "Pool C: EquitX xBTC (XLM collateral, minimum ratio 110 %, no interest)"
ORACLE_C=$(stellar contract deploy --wasm $W/price_adapter.wasm --source-account "$ADMIN" $NET --alias nl-price-adapter-c -- \
  --admin "$A_ADMIN" --max_age 900 2>/dev/null | tail -1)
save ORACLE_C "$ORACLE_C"
XBTC=$(stellar contract deploy --wasm vendor/equitx/xasset.wasm --source-account "$ADMIN" $NET --alias nl-xbtc -- \
  --admin "$A_ADMIN" --xlm_sac "$XLM" --xlm_contract "$ORACLE_C" --asset_contract "$ORACLE_C" \
  --pegged_asset BTC --min_collat_ratio 11000 --name "Bitcoin xAsset" --symbol xBTC \
  --decimals 7 --annual_interest_rate 0 2>/dev/null | tail -1)
save XBTC "$XBTC"
inv "$ADMIN" "$ORACLE_C" set_route --asset "$XLM"  --oracle "$REFLECTOR_CEX" --symbol XLM --factor 10000000 >/dev/null 2>&1
inv "$ADMIN" "$ORACLE_C" set_route --asset "$XBTC" --oracle "$REFLECTOR_CEX" --symbol BTC --factor 10000000 >/dev/null 2>&1
inv "$ADMIN" "$ORACLE_C" set_alias --symbol XLM --asset "$XLM"  >/dev/null 2>&1
inv "$ADMIN" "$ORACLE_C" set_alias --symbol BTC --asset "$XBTC" >/dev/null 2>&1

H_CDP_SHIELD=$(stellar contract upload --wasm $W/cdp_shield.wasm --source-account "$ADMIN" $NET 2>/dev/null | tail -1)
save H_CDP_SHIELD "$H_CDP_SHIELD"   # the web app deploys new pool C Shields from this hash
SHIELD_C=$(stellar contract deploy --wasm $W/cdp_shield.wasm --source-account "$ADMIN" $NET --alias nl-shield-c -- \
  --owner "$A_BORROWER" --engine "$ENGINE" --xasset "$XBTC" --xlm "$XLM" 2>/dev/null | tail -1)
save SHIELD_C "$SHIELD_C"

pc() { view "$ORACLE_C" lastprice --asset "{\"Other\":\"$1\"}" | grep -oE '"price":"[0-9]+' | grep -oE '[0-9]+$'; }
P_XLM=$(pc XLM); P_BTC=$(pc BTC)
# Health 1.40 on EquitX = collateral ratio 154 % (1.40 x 110 %).
C_XLM=30000000000                                                                   # 3,000 XLM
C_DEBT=$(awk -v a="$C_XLM" -v x="$P_XLM" -v b="$P_BTC" 'BEGIN { printf "%d", a * x / b / 1.10 / 1.40 }')
echo "    3,000 XLM at \$$(awk -v p="$P_XLM" 'BEGIN{print p/1e7}'), BTC \$$(awk -v p="$P_BTC" 'BEGIN{print p/1e7}') -> borrow $(awk -v d="$C_DEBT" 'BEGIN{print d/1e7}') xBTC"
inv "$BORROWER" "$SHIELD_C" open --collateral "$C_XLM" --debt "$C_DEBT" >/dev/null 2>&1

# The outside rescuer needs xBTC: they mint some on their own, very safe CDP.
log "Lender mints xBTC to rescue with (own CDP, ratio 300 %)"
R_XLM=60000000000                                                                   # 6,000 XLM
R_DEBT=$(awk -v a="$R_XLM" -v x="$P_XLM" -v b="$P_BTC" 'BEGIN { printf "%d", a * x / b / 3.00 }')
inv "$LENDER" "$XBTC" open_cdp --lender "$A_LENDER" --collateral "$R_XLM" --asset_lent "$R_DEBT" >/dev/null 2>&1
echo "    lender holds $(awk -v d="$(view "$XBTC" balance --id "$A_LENDER" | tr -d '"')" 'BEGIN{print d/1e7}') xBTC"

log "Health"
echo "A: $(view "$ENGINE" health --shield "$SHIELD_A")"
echo "B: $(view "$ENGINE" health --shield "$SHIELD_B")"
echo "C: $(view "$ENGINE" health --shield "$SHIELD_C")"
log "Done. Addresses in $OUT"
