// Paper-trading demo with a random market. Run: npm run sim
import { CopyEngine } from "./engine.ts";
import { SimExecutor, FixedPrice } from "./sim.ts";
import { defaultConfig } from "./config.ts";

const cfg = defaultConfig;
const e = new CopyEngine(cfg, new SimExecutor(cfg), new FixedPrice(125));
e.setRanking(["Trader1", "Trader2", "Trader3", "Trader4", "Trader5"]);
let ts = Date.now();
for (let i = 0; i < 30; i++) {
  const w = e.activeTrader!;
  const mint = "TOKEN" + i;
  await e.onTraderTrade({ wallet: w, mint, side: "buy", priceSol: 1e-6, ts: ts++ });
  const exit = 1e-6 * Math.exp((Math.random() - 0.55) * 1.5);
  await e.onPrice(mint, exit, ts++);
  await e.onTraderTrade({ wallet: w, mint, side: "sell", priceSol: exit, ts: ts++ });
}
for (const ev of e.events) {
  if (ev.type === "closed") console.log(`${ev.trade.trader} ${ev.trade.mint} ${ev.trade.reason} ${ev.trade.pnlEur.toFixed(2)} EUR`);
  else if (ev.type !== "opened") console.log(">>", ev.type, "reason" in ev ? ev.reason : "", "to" in ev ? ev.to : "");
}
const s = e.state;
console.log(`\nTotal PnL: ${s.totalPnlEur.toFixed(2)} EUR | active: ${s.activeTrader} | paused: ${s.paused}`);
