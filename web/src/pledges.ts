// Rescue pledges seen from the web app: what an escrow really costs, and how a backer opens one.
import { Address, hash, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { NL, ONE, build, ensureFeePayer, submitAssembled, submitOp } from "./chain";

/** Trustless Work single-release escrow, the code already on testnet. */
const TW_HASH = "71f5c9d26141fa518c9012c2fb33e640b9df2fef13c9c90370883228acfe394c";

export type Pledge = { escrow: string; backer: string; minFee: bigint; capacity: bigint };

/** The escrow pays a 0.3 % fee on its WHOLE amount, even when the rescue uses a small part of it (to our admin on testnet). */
export const escrowCost = (amount: bigint) => (amount * 30n) / 10_000n;
const amountOf = (p: Pledge) => (p.capacity * 10_000n) / 9_970n;

/** The fee from which this pledge rescues `debt` without losing money: the backer's minimum, or more. */
export function pledgeFee(p: Pledge, debt: bigint): bigint {
  const cost = (escrowCost(amountOf(p)) * BigInt(ONE)) / debt + 1n;
  return cost > p.minFee ? cost : p.minFee;
}

type Call = (contractId: string, fn: string, args: Record<string, unknown>) => Promise<unknown>;

/** Open a Trustless Work escrow, fund it and register it as a pledge. The backer signs twice: fund, register. */
export async function openPledge(backer: string, amount: bigint, minFee: bigint, call: Call) {
  const kp = await ensureFeePayer();
  // The escrow's code gives its deployer no right: the fee payer can do it.
  const { value } = await submitOp(
    xdr.HostFunction.hostFunctionTypeCreateContractV2(
      new xdr.CreateContractArgsV2({
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new xdr.ContractIdPreimageFromAddress({
            address: Address.fromString(kp.publicKey()).toScAddress(),
            salt: hash(Buffer.from(`neverliq-pledge:${backer}:${Date.now()}`)),
          }),
        ),
        executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(TW_HASH, "hex")),
        constructorArgs: [],
      }),
    ),
    [],
  );
  const escrow = String(value);
  const desk = NL.PLEDGE_DESK;
  const terms = {
    engagement_id: `neverliq-pledge-${Math.floor(Date.now() / 1000)}`,
    title: "NeverLiq rescue pledge",
    description: "USDC kept ready to rescue a NeverLiq loan",
    amount,
    platform_fee: 0,
    receiver_memo: 0,
    roles: { approver: desk, service_provider: backer, platform: NL.ADMIN, release_signer: desk, dispute_resolver: desk, receiver: desk },
    milestones: [{ description: "Rescue a NeverLiq loan", status: "standing by", evidence: "", approved: false }],
    flags: { disputed: false, released: false, resolved: false },
    trustline: { address: NL.USDC },
  };
  await submitAssembled(await build(escrow, "initialize_escrow", { escrow_properties: terms }));
  await call(escrow, "fund_escrow", { signer: backer, expected_escrow: terms, amount });
  await call(desk, "register", { escrow, min_fee: minFee });
  return escrow;
}
