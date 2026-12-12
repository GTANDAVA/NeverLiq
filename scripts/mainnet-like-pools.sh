#!/usr/bin/env bash
# Pools with the settings read on mainnet (12 Dec 2026), next to the existing deployment:
#   A  XLM -> USDC    settings of Blend "Fixed v2.1" CBAKAZUE...QWAO
#   B  CETES -> USDC  settings of the Etherfuse pool CDMAVJPF...PVAI
#   C  EquitX xBTC    1 % interest a year, as on mainnet CDXPUKGX...5FFD
# Tokens, Blend core, oracles, engine, vault and pledge desk are kept. The old
# addresses stay in deployments/testnet-before-mainnet-settings.env.
# Every step is saved at once in testnet.env.new, so a failed run can be resumed.
#   bash scripts/mainnet-like-pools.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ADMIN_KEY=${ADMIN_KEY:-greg}; LENDER_KEY=${LENDER_KEY:-arbitre}; BORROWER_KEY=${BORROWER_KEY:-alice}
NET="--network testnet"; ENV=deployments/testnet.env; NEW=deployments/testnet.env.new
W=target/wasm32v1-none/release
# shellcheck disable=SC1090
source <(tr -d '\r' < "$ENV")
touch "$NEW"
NEWVARS=(POOL_A POOL_B SHIELD_A SHIELD_B XBTC H_CDP_SHIELD SHIELD_C)
for k in "${NEWVARS[@]}"; do unset "$k"; done
STEP=""
# shellcheck disable=SC1090
source "$NEW"
save() { echo "$1=$2" >> "$NEW"; echo "    $1=$2"; }
step() { case " $STEP " in *" $1 "*) return 1 ;; *) echo "=== $1"; return 0 ;; esac; }
ok() { STEP="$STEP $1"; echo "STEP=\"$STEP\"" >> "$NEW"; }
inv() { local s=$1 id=$2; shift 2; stellar contract invoke --id "$id" --source-account "$s" $NET --send yes -- "$@" 2>"${TEMP:-/tmp}/nl-err" || { tail -5 "${TEMP:-/tmp}/nl-err" >&2; return 1; }; }
view() { stellar contract invoke --id "$1" --source-account "$ADMIN_KEY" $NET --send no -- "${@:2}" 2>/dev/null; }
addr() { grep -oE 'C[A-Z2-7]{55}' | tail -1; }
price() { view "$1" lastprice --asset "$2" | grep -oE '"price":"[0-9]+' | grep -oE '[0-9]+$'; }

stellar contract build >/dev/null

if step funds; then
  # Backstop deposits: 50,000 BLND:USDC shares per pool (Blend's activation threshold).
  inv "$ADMIN_KEY" "$COMET" join_pool --pool_amount_out 1000000000000 \
    --max_amounts_in '["20000000000000","500000000000"]' --user "$ADMIN" >/dev/null
  inv "$ADMIN_KEY" "$USDC" mint --to "$LENDER" --amount 4000000000000 >/dev/null     # 400,000 USDC
  inv "$ADMIN_KEY" "$CETES" mint --to "$BORROWER" --amount 200000000000 >/dev/null   # 20,000 CETES
  inv "$ADMIN_KEY" "$XLM" transfer --from "$ADMIN" --to "$BORROWER" --amount 65000000000 >/dev/null
  ok funds
fi

# reserve <index> <c_factor> <l_factor> <util> <max_util> <r_base> <r_one> <r_two> <reactivity>
reserve() { echo "{\"c_factor\":$2,\"decimals\":7,\"enabled\":true,\"index\":$1,\"l_factor\":$3,\"max_util\":$5,\"r_base\":$6,\"r_one\":$7,\"r_three\":50000000,\"r_two\":$8,\"reactivity\":$9,\"supply_cap\":\"10000000000000000\",\"util\":$4}"; }
USDC_R=$(reserve 1 9500000 9500000 8000000 9000000 300000 400000 1200000 20)

create() { # create <name> <salt> : prints the pool address
  inv "$ADMIN_KEY" "$FACTORY" deploy --admin "$ADMIN" --name "$1" --salt "$(printf '%064x' "$2")" \
    --oracle "$ORACLE_ID" --backstop_take_rate 2000000 --max_positions 6 --min_collateral 50000000 | addr
}
configure() { # configure <pool> <collateral> <collateral reserve>
  inv "$ADMIN_KEY" "$1" queue_set_reserve --asset "$2" --metadata "$3" >/dev/null
  inv "$ADMIN_KEY" "$1" set_reserve --asset "$2" >/dev/null
  inv "$ADMIN_KEY" "$1" queue_set_reserve --asset "$USDC" --metadata "$USDC_R" >/dev/null
  inv "$ADMIN_KEY" "$1" set_reserve --asset "$USDC" >/dev/null
  inv "$ADMIN_KEY" "$BACKSTOP" deposit --from "$ADMIN" --pool_address "$1" --amount 500000000000 >/dev/null
  inv "$ADMIN_KEY" "$1" set_status --pool_status 3 >/dev/null
  inv "$ADMIN_KEY" "$1" update_status >/dev/null
}
# Demo liquidity: the lender supplies 200,000 USDC and borrows 158,000 back, so the
# pool sits near mainnet's 80 % target usage and its live rate is representative.
liquidity() {
  inv "$LENDER_KEY" "$1" submit --from "$LENDER" --spender "$LENDER" --to "$LENDER" \
    --requests "[{\"address\":\"$USDC\",\"amount\":\"2000000000000\",\"request_type\":2},{\"address\":\"$USDC\",\"amount\":\"1580000000000\",\"request_type\":4}]" >/dev/null
}
SALT=$(date +%s)
if step createA; then POOL_A=$(create "NeverLiq XLM-USDC" "${SALT}1"); save POOL_A "$POOL_A"; ok createA; fi
if step configA; then configure "$POOL_A" "$XLM" "$(reserve 0 7500000 7500000 4000000 7000000 100000 300000 3000000 50)"; ok configA; fi
if step liquidA; then liquidity "$POOL_A"; ok liquidA; fi
if step createB; then POOL_B=$(create "NeverLiq CETES-USDC" "${SALT}2"); save POOL_B "$POOL_B"; ok createB; fi
if step configB; then configure "$POOL_B" "$CETES" "$(reserve 0 8000000 8000000 5000000 9000000 100000 200000 1000000 20)"; ok configB; fi
if step liquidB; then liquidity "$POOL_B"; ok liquidB; fi

shield() { # shield <alias> <pool> <collateral>
  stellar contract deploy --wasm-hash "$H_SHIELD" --source-account "$ADMIN_KEY" $NET --alias "$1" -- \
    --owner "$BORROWER" --engine "$ENGINE" --pool "$2" --collateral "$3" --debt "$USDC" 2>/dev/null | addr
}
if step shieldA; then SHIELD_A=$(shield nl-shield-a "$POOL_A" "$XLM"); save SHIELD_A "$SHIELD_A"; ok shieldA; fi
if step shieldB; then SHIELD_B=$(shield nl-shield-b "$POOL_B" "$CETES"); save SHIELD_B "$SHIELD_B"; ok shieldB; fi

P_USDC=$(price "$ORACLE_ID" "{\"Stellar\":\"$USDC\"}")
loan() { # loan <shield> <token> <amount> <c x l factor>: health 1.40 at live prices
  local p debt; p=$(price "$ORACLE_ID" "{\"Stellar\":\"$2\"}")
  debt=$(awk -v a="$3" -v p="$p" -v u="$P_USDC" -v f="$4" 'BEGIN { printf "%d", a * p / u * f / 1.40 }')
  inv "$BORROWER_KEY" "$1" deposit_collateral --amount "$3" >/dev/null
  inv "$BORROWER_KEY" "$1" borrow --amount "$debt" >/dev/null
}
if step loanA; then loan "$SHIELD_A" "$XLM" 35000000000 0.7125; ok loanA; fi      # 3,500 XLM
if step loanB; then loan "$SHIELD_B" "$CETES" 200000000000 0.76; ok loanB; fi     # 20,000 CETES

if step xbtc; then
  XBTC=$(stellar contract deploy --wasm vendor/equitx/xasset.wasm --source-account "$ADMIN_KEY" $NET --alias nl-xbtc -- \
    --admin "$ADMIN" --xlm_sac "$XLM" --xlm_contract "$ORACLE_C" --asset_contract "$ORACLE_C" \
    --pegged_asset BTC --min_collat_ratio 11000 --name "Bitcoin xAsset" --symbol xBTC \
    --decimals 7 --annual_interest_rate 100 2>/dev/null | addr)
  save XBTC "$XBTC"
  inv "$ADMIN_KEY" "$ORACLE_C" set_route --asset "$XBTC" --oracle CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63 --symbol BTC --factor 10000000 >/dev/null
  inv "$ADMIN_KEY" "$ORACLE_C" set_alias --symbol BTC --asset "$XBTC" >/dev/null
  ok xbtc
fi
P_XLM=$(price "$ORACLE_C" '{"Other":"XLM"}'); P_BTC=$(price "$ORACLE_C" '{"Other":"BTC"}')
if step shieldC; then
  H_CDP_SHIELD=$(stellar contract upload --wasm $W/cdp_shield.wasm --source-account "$ADMIN_KEY" $NET 2>/dev/null | tail -1)
  save H_CDP_SHIELD "$H_CDP_SHIELD"
  SHIELD_C=$(stellar contract deploy --wasm-hash "$H_CDP_SHIELD" --source-account "$ADMIN_KEY" $NET --alias nl-shield-c -- \
    --owner "$BORROWER" --engine "$ENGINE" --xasset "$XBTC" --xlm "$XLM" 2>/dev/null | addr)
  save SHIELD_C "$SHIELD_C"; ok shieldC
fi
if step loanC; then
  inv "$BORROWER_KEY" "$SHIELD_C" open --collateral 30000000000 \
    --debt "$(awk -v x="$P_XLM" -v b="$P_BTC" 'BEGIN { printf "%d", 30000000000 * x / b / 1.10 / 1.40 }')" >/dev/null
  ok loanC
fi
if step rescuerC; then   # the outside rescuer mints xBTC on a safe CDP of their own (ratio 300 %)
  inv "$LENDER_KEY" "$XBTC" open_cdp --lender "$LENDER" --collateral 60000000000 \
    --asset_lent "$(awk -v x="$P_XLM" -v b="$P_BTC" 'BEGIN { printf "%d", 60000000000 * x / b / 3.00 }')" >/dev/null
  ok rescuerC
fi

# Switch the app to the new addresses, keeping the order and every other line.
cp -n "$ENV" deployments/testnet-before-mainnet-settings.env
for k in "${NEWVARS[@]}"; do sed -i "s|^$k=.*|$k=${!k}|" "$ENV"; done
rm "$NEW"
for s in "$SHIELD_A" "$SHIELD_B" "$SHIELD_C"; do view "$ENGINE" health --shield "$s"; done
echo "Done: $ENV"
