import { Buffer } from "buffer";
// Stellar plumbing: RPC, the fee payer, contract clients and submission.
//
// The passkey wallet never holds XLM for fees. Its owner signs only the
// authorization ("I, the wallet, allow this call"), and a small testnet fee
// payer account (funded by friendbot, kept in this browser) pays the network
// fee and submits. In production this is the job of a relayer.

import {
  Address,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  type Transaction,
  TransactionBuilder,
  contract,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

declare const __NL__: Record<string, string>;
export const NL = __NL__;

export const RPC_URL = "https://soroban-testnet.stellar.org";
export const PASSPHRASE = Networks.TESTNET;

// A short network cut must not stop a rescue: ask the RPC again (3 times) when no answer came at all.
// Safe for sending too: it is the same signed transaction, which the network accepts only once.
const plainFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith(RPC_URL) || input instanceof Request) return plainFetch(input, init);
  for (let attempt = 1; ; attempt++) {
    try {
      return await plainFetch(input, init);
    } catch (e) {
      if (attempt === 4 || init?.signal?.aborted) throw e;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
};

export const server = new rpc.Server(RPC_URL);

// ---------------------------------------------------------------- fee payer

const FEE_PAYER_KEY = "neverliq:fee-payer";

export function feePayer(): Keypair {
  const saved = localStorage.getItem(FEE_PAYER_KEY);
  if (saved) return Keypair.fromSecret(saved);
  const kp = Keypair.random();
  localStorage.setItem(FEE_PAYER_KEY, kp.secret());
  return kp;
}

/** Make sure the fee payer exists on testnet (friendbot gives it 10,000 test XLM). */
export async function ensureFeePayer(): Promise<Keypair> {
  const kp = feePayer();
  try {
    await server.getAccount(kp.publicKey());
  } catch {
    const r = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
    if (!r.ok) throw new Error("Friendbot could not fund the testnet fee payer");
  }
  return kp;
}

/** Replace the fee payer with a new friendbot-funded account (testnet only). */
export async function renewFeePayer(): Promise<Keypair> {
  localStorage.removeItem(FEE_PAYER_KEY);
  for (const k of [...clients.keys()]) if (k.endsWith(":true")) clients.delete(k);
  return ensureFeePayer();
}

// ---------------------------------------------------------------- clients

const clients = new Map<string, Promise<contract.Client>>();

/** Typed-from-chain client for any deployed contract (reads its spec on-chain). */
// Reads simulate from a placeholder account; writes use the fee payer as source.
export function client(contractId: string, write = false): Promise<contract.Client> {
  const key = `${contractId}:${write}`;
  let c = clients.get(key);
  if (!c) {
    c = contract.Client.from({
      contractId,
      rpcUrl: RPC_URL,
      networkPassphrase: PASSPHRASE,
      ...(write ? { publicKey: feePayer().publicKey() } : {}),
    });
    clients.set(key, c);
    // Never keep a failure: after a network cut, the next read must try again.
    c.catch(() => clients.delete(key));
  }
  return c;
}

/** Read-only call: simulate and return the result. */
export async function read<T = any>(contractId: string, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const c: any = await client(contractId);
  const tx = await c[fn](args);
  const r = tx.result;
  if (r && typeof r === "object" && "isOk" in r) {
    if (r.isErr()) throw new Error(`${fn}: contract error ${r.unwrapErr()?.message ?? ""}`);
    return r.unwrap();
  }
  return r as T;
}

/** Build (simulate) a write call. Sign wallet auth on it before `submitAssembled`. */
export async function build(contractId: string, fn: string, args: Record<string, unknown> = {}) {
  await ensureFeePayer();
  const c: any = await client(contractId, true);
  return (await c[fn](args)) as contract.AssembledTransaction<any>;
}

// ---------------------------------------------------------------- submission

/**
 * Simulate, then add half more to the network's resource fee. The auction fee rises between the simulation
 * and the ledger, so the exact amount can fall short ("insufficient refundable fee"); what is not used of
 * the refundable part comes back.
 */
export async function prepare(raw: Transaction): Promise<Transaction> {
  const sim = await server.simulateTransaction(raw);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const fee = ((BigInt(sim.minResourceFee) * 3n) / 2n).toString();
  sim.minResourceFee = fee;
  sim.transactionData.setResourceFee(fee);
  return rpc.assembleTransaction(raw, sim).build();
}

/**
 * Submit one host-function call with its (already signed) auth entries,
 * the fee payer as source. Re-simulates so the resources include the
 * passkey signature check.
 */
export async function submitOp(func: xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[]) {
  const kp = await ensureFeePayer();
  const account = await server.getAccount(kp.publicKey());
  const raw = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func, auth }))
    .setTimeout(60)
    .build();
  const prepared = await prepare(raw);
  prepared.sign(kp);
  return send(prepared);
}

/** Submit an AssembledTransaction (wallet auth already signed if needed). */
export async function submitAssembled(tx: contract.AssembledTransaction<any>) {
  const op = tx.built!.operations[0] as Operation.InvokeHostFunction;
  return submitOp(op.func, op.auth ?? []);
}

/** Submit a signed deployment carrier produced by Passkey Kit. */
export async function submitXdr(signedTx: string) {
  const tx = TransactionBuilder.fromXDR(signedTx, PASSPHRASE) as any;
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  return submitOp(op.func, op.auth ?? []);
}

export async function send(tx: any) {
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`Transaction refused: ${sent.errorResult?.result().switch().name}`);
  for (let i = 0; i < 30; i++) {
    const got = await server.getTransaction(sent.hash);
    if (got.status === "SUCCESS") {
      return { hash: sent.hash, value: got.returnValue ? scValToNative(got.returnValue) : undefined };
    }
    if (got.status === "FAILED") throw new Error(`Transaction failed (${sent.hash.slice(0, 8)}…)`);
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("Transaction not confirmed in time");
}

// ---------------------------------------------------------------- helpers

/** Deploy the user's own Shield on pool A or B (Blend) or C (EquitX xBTC). */
export async function deployShield(owner: string, pool: "A" | "B" | "C" = "A") {
  const kp = await ensureFeePayer();
  const salt = hash(Buffer.from(`neverliq-shield:${owner}:${Date.now()}`));
  const func = xdr.HostFunction.hostFunctionTypeCreateContractV2(
    new xdr.CreateContractArgsV2({
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(kp.publicKey()).toScAddress(), salt }),
      ),
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(pool === "C" ? NL.H_CDP_SHIELD : NL.H_SHIELD, "hex")),
      constructorArgs: (pool === "C"
        ? [owner, NL.ENGINE, NL.XBTC, NL.XLM] // cdp-shield: owner, engine, xAsset, XLM
        : [owner, NL.ENGINE, pool === "B" ? NL.POOL_B : NL.POOL_A, pool === "B" ? NL.CETES : NL.XLM, NL.USDC]
      ).map((a) => nativeToScVal(Address.fromString(a))),
    }),
  );
  const res = await submitOp(func, []);
  return String(res.value);
}

/** 20,000 test CETES from the tap contract, once per wallet (testnet only). */
export async function dripCetes(wallet: string) {
  const tx = await build(NL.CETES_TAP, "drip", { to: wallet });
  return submitAssembled(tx);
}

/** Send test XLM from the fee payer to the passkey wallet (testnet only). */
export async function fundWallet(wallet: string, xlm: number) {
  let kp = await ensureFeePayer();
  // Friendbot gives the fee payer 10,000 test XLM once. When what is left cannot cover this gift
  // (plus a margin for fees), start a fresh fee payer: friendbot funds each new account.
  const left = BigInt(await read(NL.XLM, "balance", { id: kp.publicKey() }));
  if (left < BigInt(Math.round((xlm + 100) * 1e7))) kp = await renewFeePayer();
  const tx = await build(NL.XLM, "transfer", {
    from: kp.publicKey(),
    to: wallet,
    amount: BigInt(Math.round(xlm * 1e7)),
  });
  return submitAssembled(tx);
}

export const ONE = 10_000_000;
export const fmt = (v: bigint | number | string, d = 2) =>
  (Number(v) / ONE).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
