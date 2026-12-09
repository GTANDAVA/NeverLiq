#!/usr/bin/env bash
# NeverLiq — full testnet deployment.
#
# Deploys, with the real Blend v2 contracts (vendor/blend):
#   test tokens USDC / BLND / CETES (issued by the admin account, testnet only),
#   Blend core (emitter, comet BLND:USDC, backstop, pool factory),
#   the demo SEP-40 price feed,
#   pool A (XLM collateral, USDC debt) and pool B (CETES collateral, USDC debt),
#   the NeverLiq engine and Rescue Vault,
#   one Shield account per pool for the borrower, with an open loan.
#
# Roles (stellar CLI identities):
#   ADMIN    issues the test tokens, admin of everything
#   LENDER   supplies USDC to the pools, deposits in the vault, outside rescuer
#   BORROWER owns the Shield accounts
#
# Usage (Git Bash):  bash scripts/deploy-testnet.sh
#   REUSE=deployments/testnet.v1.env bash scripts/deploy-testnet.sh   (keep Blend + pools, redeploy NeverLiq)
# Addresses are saved as stellar CLI aliases (nl-*) and in deployments/testnet.env

set -euo pipefail
cd "$(dirname "$0")/.."

ADMIN=${ADMIN:-greg}
LENDER=${LENDER:-arbitre}
BORROWER=${BORROWER:-alice}
NET="--network testnet"
OUT=deployments/testnet.env
mkdir -p deployments

A_ADMIN=$(stellar keys address "$ADMIN")
A_LENDER=$(stellar keys address "$LENDER")
A_BORROWER=$(stellar keys address "$BORROWER")

log() { echo; echo "=== $*"; }
save() { echo "$1=$2" >> "$OUT"; echo "    $1=$2"; }
inv() { # inv <source> <contract> <fn> [args...]
  local src=$1 id=$2; shift 2
  stellar contract invoke --id "$id" --source-account "$src" $NET --send yes -- "$@"
}
salt() { printf '%064x' "$1"; }

: > "$OUT"
save ADMIN "$A_ADMIN"; save LENDER "$A_LENDER"; save BORROWER "$A_BORROWER"

# ---------------------------------------------------------------- build
log "Build NeverLiq contracts"
stellar contract build >/dev/null

W=target/wasm32v1-none/release
if [ -n "${REUSE:-}" ]; then
  # Keep the tokens, Blend core, price feed and pools of an earlier run;
  # redeploy only the NeverLiq contracts and open fresh loans.
  log "Reusing Blend + pools from $REUSE"
  eval "$(grep -E "^(USDC|BLND|CETES|XLM|H_POOL|BACKSTOP|FACTORY|EMITTER|COMET|FEED|POOL_A|POOL_B)=" "$REUSE")"
  for k in USDC BLND CETES XLM H_POOL BACKSTOP FACTORY EMITTER COMET FEED POOL_A POOL_B; do save "$k" "${!k}"; done
  stellar contract invoke --id "$FEED" --source-account "$ADMIN" $NET --send yes -- set_price --asset "$XLM" --price 2500000 >/dev/null 2>&1
  stellar contract invoke --id "$FEED" --source-account "$ADMIN" $NET --send yes -- set_price --asset "$CETES" --price 550000 >/dev/null 2>&1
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

# ---------------------------------------------------------------- price feed
log "Demo price feed (SEP-40)"
FEED=$(stellar contract deploy --wasm $W/price_feed.wasm --source-account "$ADMIN" $NET --alias nl-price-feed -- \
  --admin "$A_ADMIN" --decimals 7 --resolution 300 2>/dev/null | tail -1)
save FEED "$FEED"
inv "$ADMIN" "$FEED" set_price --asset "$XLM"   --price 2500000  >/dev/null   # $0.25
inv "$ADMIN" "$FEED" set_price --asset "$USDC"  --price 10000000 >/dev/null   # $1.00
inv "$ADMIN" "$FEED" set_price --asset "$CETES" --price 550000   >/dev/null   # $0.055 (demo value)

# ---------------------------------------------------------------- pools
reserve() { # reserve <index>
  echo "{\"c_factor\":7500000,\"decimals\":7,\"enabled\":true,\"index\":$1,\"l_factor\":7500000,\"max_util\":9500000,\"r_base\":100000,\"r_one\":500000,\"r_three\":15000000,\"r_two\":5000000,\"reactivity\":20,\"supply_cap\":\"1000000000000000\",\"util\":7500000}"
}
pool() { # pool <name> <salt-n> <collateral>
  local id
  id=$(inv "$ADMIN" "$FACTORY" deploy --admin "$A_ADMIN" --name "$1" --salt "$(salt $((RUN * 10 + $2)))" \
       --oracle "$FEED" --backstop_take_rate 1000000 --max_positions 4 --min_collateral 10000000 | tr -d '"')
  inv "$ADMIN" "$id" queue_set_reserve --asset "$3"    --metadata "$(reserve 0)" >/dev/null
  inv "$ADMIN" "$id" set_reserve --asset "$3" >/dev/null
  inv "$ADMIN" "$id" queue_set_reserve --asset "$USDC" --metadata "$(reserve 1)" >/dev/null
  inv "$ADMIN" "$id" set_reserve --asset "$USDC" >/dev/null
  inv "$ADMIN" "$BACKSTOP" deposit --from "$A_ADMIN" --pool_address "$id" --amount 500000000000 >/dev/null
  inv "$ADMIN" "$id" set_status --pool_status 3 >/dev/null
  inv "$ADMIN" "$id" update_status >/dev/null
  echo "$id"
}
log "Pool A: XLM -> USDC"
POOL_A=$(pool "NeverLiq A XLM-USDC" 3 "$XLM"); save POOL_A "$POOL_A"
log "Pool B: CETES -> USDC"
POOL_B=$(pool "NeverLiq B CETES-USDC" 4 "$CETES"); save POOL_B "$POOL_B"

log "Lender: 10,000 USDC in each pool"
inv "$ADMIN" "$USDC" mint --to "$A_LENDER" --amount 300000000000 >/dev/null   # 30,000 USDC
for p in "$POOL_A" "$POOL_B"; do
  inv "$LENDER" "$p" submit --from "$A_LENDER" --spender "$A_LENDER" --to "$A_LENDER" \
    --requests "[{\"address\":\"$USDC\",\"amount\":\"100000000000\",\"request_type\":0}]" >/dev/null
done

fi

# ---------------------------------------------------------------- NeverLiq
log "NeverLiq engine"
ENGINE=$(stellar contract deploy --wasm $W/engine.wasm --source-account "$ADMIN" $NET --alias nl-engine -- \
  --admin "$A_ADMIN" \
  --settings '{"cap_share":"5000000","fee_step":"5000","max_fee":"500000","target_hf":"12500000","trigger_hf":"11000000"}' \
  2>/dev/null | tail -1)
save ENGINE "$ENGINE"

log "Rescue Vault (+3,000 USDC from the lender)"
VAULT=$(stellar contract deploy --wasm $W/vault.wasm --source-account "$ADMIN" $NET --alias nl-vault -- \
  --admin "$A_ADMIN" --engine "$ENGINE" --usdc "$USDC" --oracle "$FEED" \
  --limits '{"max_share":"5000000","min_fee":"100000","min_hf":"10000000"}' 2>/dev/null | tail -1)
save VAULT "$VAULT"
inv "$LENDER" "$VAULT" deposit --from "$A_LENDER" --amount 30000000000 >/dev/null

log "Shield accounts of the borrower"
SHIELD_A=$(stellar contract deploy --wasm $W/shield.wasm --source-account "$ADMIN" $NET --alias nl-shield-a -- \
  --owner "$A_BORROWER" --engine "$ENGINE" --pool "$POOL_A" --collateral "$XLM" --debt "$USDC" 2>/dev/null | tail -1)
save SHIELD_A "$SHIELD_A"
SHIELD_B=$(stellar contract deploy --wasm $W/shield.wasm --source-account "$ADMIN" $NET --alias nl-shield-b -- \
  --owner "$A_BORROWER" --engine "$ENGINE" --pool "$POOL_B" --collateral "$CETES" --debt "$USDC" 2>/dev/null | tail -1)
save SHIELD_B "$SHIELD_B"

log "Loans: A = 4,000 XLM -> 400 USDC ; B = 20,000 CETES -> 440 USDC (health 1.41 each)"
inv "$BORROWER" "$SHIELD_A" deposit_collateral --amount 40000000000 >/dev/null
inv "$BORROWER" "$SHIELD_A" borrow --amount 4000000000 >/dev/null
inv "$ADMIN" "$CETES" mint --to "$A_BORROWER" --amount 200000000000 >/dev/null
inv "$BORROWER" "$SHIELD_B" deposit_collateral --amount 200000000000 >/dev/null
inv "$BORROWER" "$SHIELD_B" borrow --amount 4400000000 >/dev/null

log "Health"
echo "A: $(stellar contract invoke --id "$ENGINE" --source-account "$ADMIN" $NET --send no -- health --shield "$SHIELD_A")"
echo "B: $(stellar contract invoke --id "$ENGINE" --source-account "$ADMIN" $NET --send no -- health --shield "$SHIELD_B")"
log "Done. Addresses in $OUT"
