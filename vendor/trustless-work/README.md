# Trustless Work escrow (not stored here)

NeverLiq Rescue Pledges keep the backers' USDC in a
[Trustless Work](https://www.trustlesswork.com) single-release escrow
(source: https://github.com/Trustless-Work/Trustless-Work-Smart-Escrow).

That repository has no license file, so the compiled escrow is **not** part of
this repository. `bash scripts/fetch-vendor.sh` reads it from a Trustless Work
escrow already deployed on Stellar testnet
(`CB5FLCYCMXNRYLUB6XPPK6QWPPGWLTCTNFJNKISLP2GD5XZHVVK4LB5N`) and checks its
hash (`71f5c9d2…394c`). It is used:

- by the `contracts/pledge` unit tests (`contractimport!`);
- on testnet, where new escrows are deployed from that same code hash, already
  on chain: NeverLiq never uploads it.
