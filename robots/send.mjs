// Sends one price to a NeverLiq price feed, signed with the robot's own key (no CLI needed: used on GitHub).
import { Contract, Keypair, TransactionBuilder, nativeToScVal, rpc } from "@stellar/stellar-sdk";

const RPC_URL = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = process.env.NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";

/** set_symbol_price(symbol, price) on `feed`; resolves with the transaction hash once it is in a ledger. */
export async function sendPrice({ secret, feed, symbol, price }) {
  const key = Keypair.fromSecret(secret);
  const server = new rpc.Server(RPC_URL);
  const account = await server.getAccount(key.publicKey());
  const tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(feed).call("set_symbol_price",
      nativeToScVal(symbol, { type: "symbol" }),
      nativeToScVal(price, { type: "i128" })))
    .setTimeout(60)
    .build();
  const ready = await server.prepareTransaction(tx);
  ready.sign(key);
  const sent = await server.sendTransaction(ready);
  if (sent.status === "ERROR") throw new Error(`refused by the network: ${sent.errorResult?.result().switch().name ?? "error"}`);
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const got = await server.getTransaction(sent.hash);
    if (got.status === "SUCCESS") return sent.hash;
    if (got.status === "FAILED") throw new Error(`transaction failed: ${sent.hash}`);
  }
  throw new Error(`not confirmed after 60 s: ${sent.hash}`);
}
