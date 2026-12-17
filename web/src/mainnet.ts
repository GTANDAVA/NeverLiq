// The real Blend pools our testnet pools are modelled on, read live on mainnet (read only, no key).
// Shown in small next to our own figures, so anyone can compare.
import { Networks, contract } from "@stellar/stellar-sdk";
import { blendRates, toApy } from "./yields";

const RPC_URL = "https://mainnet.sorobanrpc.com";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
export const MAINNET_POOL = {
  A: "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO", // Blend "Fixed v2.1"
  B: "CDMAVJPFXPADND3YRL4BSM3AKZWCTFMX27GLLXCML3PD62HEQS5FPVAI", // Etherfuse pool
};
/** Blend's own "Borrow USDC" page: the APY and the amount available shown there are the ones we show. */
export const blendPage = (k: "A" | "B") => `https://mainnet.blend.capital/borrow/?poolId=${MAINNET_POOL[k]}&assetId=${USDC}`;

/** `open`: the pool accepts new loans (Blend status 0 or 1). `free`: USDC left before its maximum usage. */
export type RealPool = { apy?: number; free: number; open: boolean };

async function load(id: string): Promise<RealPool> {
  const c: any = await contract.Client.from({ contractId: id, rpcUrl: RPC_URL, networkPassphrase: Networks.PUBLIC });
  const value = (r: any) => (r && typeof r === "object" && "isOk" in r ? r.unwrap() : r);
  const [cfg, res] = (await Promise.all([c.get_config(), c.get_reserve({ asset: USDC })])).map((t: any) => value(t.result));
  const usdc = (tokens: unknown, rate: unknown) => (Number(tokens) * Number(rate)) / 1e19;
  const supplied = usdc(res.data.b_supply, res.data.b_rate);
  const borrowed = usdc(res.data.d_supply, res.data.d_rate);
  return {
    apy: toApy(blendRates(res.config, res.data, Number(cfg.bstop_rate)).borrowApr),
    free: Math.max(0, (supplied * Number(res.config.max_util)) / 1e7 - borrowed),
    open: Number(cfg.status) <= 1,
  };
}

/** Last known figures; refreshed in the background every 5 minutes, never blocks the page. */
export const realPools: { A?: RealPool; B?: RealPool } = {};
let next = 0;
export async function refreshRealPools(): Promise<void> {
  if (Date.now() < next) return;
  next = Date.now() + 5 * 60_000;
  await Promise.all(
    (["A", "B"] as const).map(async (k) => {
      try {
        realPools[k] = await load(MAINNET_POOL[k]);
      } catch {
        realPools[k] = undefined; // no figure rather than an old one
        next = Date.now() + 30_000;
      }
    }),
  );
}
