import { Connection, PublicKey } from "@solana/web3.js";
import { parsePumpTrade, PUMP_PROGRAM, MAX_TX_VERSION } from "../src/parse.ts";
const c = new Connection("https://api.mainnet-beta.solana.com");
const sigs = await c.getSignaturesForAddress(new PublicKey(PUMP_PROGRAM), { limit: 15 });
let n = 0;
for (const s of sigs) {
  if (s.err) continue;
  try {
    const tx: any = await c.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: MAX_TX_VERSION });
    if (!tx) continue;
    const signer = tx.transaction.message.accountKeys.find((k: any) => k.signer).pubkey.toBase58();
    const t = parsePumpTrade(tx, signer);
    console.log(s.signature.slice(0, 10), t ? `${t.side} price=${t.priceSol.toExponential(3)} SOL frac=${t.fraction ?? "-"}` : "not a swap");
    if (t) n++;
  } catch (e) { console.log("err", (e as Error).message.slice(0, 80)); }
  await new Promise((r) => setTimeout(r, 400));
}
console.log("parsed swaps:", n);
