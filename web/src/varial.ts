// Varial (ex-Freighter): the browser extension many Stellar users already have. Used on "Become a rescuer" only;
// the borrower's wallet stays the passkey smart wallet. Varial pays its own network fees.
import { getAddress, getNetworkDetails, isConnected, requestAccess, signTransaction } from "@stellar/varial-sdk";
import { Asset, BASE_FEE, Operation, TransactionBuilder, type contract } from "@stellar/stellar-sdk";
import { NL, PASSPHRASE, build, prepare, send, server } from "./chain";

const fail = (e: { message: string } | undefined) => {
  if (e) throw new Error(/declin|reject/i.test(e.message) ? "refused in Varial" : `Varial: ${e.message}`);
};

async function onTestnet() {
  const n = await getNetworkDetails();
  fail(n.error);
  if (n.networkPassphrase !== PASSPHRASE) throw new Error("switch Varial to Test Net, then try again");
}

/** Ask Varial for the user's address. */
export async function connectVarial(): Promise<string> {
  if (!(await isConnected()).isConnected) throw new Error("Varial (ex-Freighter) is not installed in this browser. Get it on varialwallet.com");
  const r = await requestAccess();
  fail(r.error);
  await onTestnet();
  return r.address;
}

async function signAndSend(tx: { toXDR(): string }, address: string) {
  await onTestnet();
  const now = await getAddress();
  if (now.address && now.address !== address) throw new Error("Varial is on another account: switch it back or connect again");
  const s = await signTransaction(tx.toXDR(), { networkPassphrase: PASSPHRASE, address });
  fail(s.error);
  return send(TransactionBuilder.fromXDR(s.signedTxXdr, PASSPHRASE));
}

/** One contract call, signed and paid by the Varial account. */
export async function varialCall(address: string, contractId: string, fn: string, args: Record<string, unknown>) {
  const draft = (await build(contractId, fn, args)) as contract.AssembledTransaction<any>;
  const { func } = draft.built!.operations[0] as Operation.InvokeHostFunction;
  const raw = new TransactionBuilder(await server.getAccount(address), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func, auth: [] }))
    .setTimeout(120)
    .build();
  return signAndSend(await prepare(raw), address);
}

/**
 * A classic account must accept a token before it can hold it (a "trustline"). One signature for both test
 * tokens, only the first time. A new account is created by friendbot.
 */
export async function acceptTokens(address: string) {
  const url = `https://horizon-testnet.stellar.org/accounts/${address}`;
  let r = await fetch(url);
  if (r.status === 404) {
    if (!(await fetch(`https://friendbot.stellar.org/?addr=${address}`)).ok) throw new Error("friendbot could not create this testnet account");
    r = await fetch(url);
  }
  const held = ((await r.json()).balances ?? []) as { asset_code?: string; asset_issuer?: string }[];
  const missing = ["USDC", "CETES"].filter((c) => !held.some((b) => b.asset_code === c && b.asset_issuer === NL.ADMIN));
  if (!missing.length) return;
  const tx = new TransactionBuilder(await server.getAccount(address), { fee: BASE_FEE, networkPassphrase: PASSPHRASE }).setTimeout(120);
  for (const c of missing) tx.addOperation(Operation.changeTrust({ asset: new Asset(c, NL.ADMIN) }));
  await signAndSend(tx.build(), address);
}
