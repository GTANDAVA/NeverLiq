// Lists the NVDA prices the robot sent on testnet over the last 24 hours: node e2e/nvda-updates.mjs
import { readFileSync } from "node:fs";
import { rpc, scValToNative } from "@stellar/stellar-sdk";

const feed = readFileSync(new URL("../../deployments/testnet.env", import.meta.url), "utf8").match(/^NVDA_FEED=(\w+)/m)[1];
const server = new rpc.Server("https://soroban-testnet.stellar.org");
const filters = [{ type: "contract", contractIds: [feed] }];
const start = (await server.getLatestLedger()).sequence - 17_280;
let cursor;
let count = 0;
for (let i = 0; i < 12; i++) {
  const r = await server.getEvents(cursor ? { cursor, filters, limit: 200 } : { startLedger: start, filters, limit: 200 });
  for (const e of r.events) {
    count++;
    console.log(e.ledgerClosedAt, "$" + (Number(scValToNative(e.value).price) / 1e7).toFixed(2));
  }
  if (r.cursor === cursor) break;
  cursor = r.cursor;
}
console.log(`${count} prices in 24 h`);
