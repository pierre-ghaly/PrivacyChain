/**
 * Cost model. Turns the measured gas of results/<label>.json into currency for a few stated
 * assumptions about the gas price and the ETH price. Only the gas is measured.
 *
 *   npm run bench:cost                          # reads results/current.json
 *   BENCH_LABEL=baseline GAS_GWEI=2,20,80 ETH_USD=3500 npm run bench:cost
 *
 * Output: results/cost-<label>.md
 */
import * as fs from "fs";
import * as path from "path";

const label = process.env.BENCH_LABEL ?? "current";
const gwei = (process.env.GAS_GWEI ?? "1,10,50").split(",").map(Number);
const ethUsd = Number(process.env.ETH_USD ?? 3000);
const dir = path.join(__dirname, "results");
const rows: { group: string; label: string; gas: number | null }[] = JSON.parse(
  fs.readFileSync(path.join(dir, `${label}.json`), "utf8"),
).rows;

const gas = (group: string, lbl: string): number => {
  const r = rows.find(x => x.group === group && x.label === lbl);
  if (!r || r.gas === null) throw new Error(`missing row: ${group} / ${lbl}`);
  return r.gas;
};
const life = (lbl: string) => gas("lifecycle", lbl);
const gov = (lbl: string) => gas("governance", lbl);

// A platform-paid exit is two transactions: the signed scheduling, then finalizeExit once the window
// has ended, then the erasure attestation.
const schedule = (() => {
  const r = rows.find(x => x.group === "exit/window/BURN" && x.label === "finalizeExit, 0 assets");
  const m = /signed schedule (\d+)/.exec((r as any)?.note ?? "");
  if (!m) throw new Error("missing signed schedule note");
  return Number(m[1]);
})();
const proof = gas("exit", "recordErasureProof");
const finalize = (n: number, policy: string) => gas(`exit/window/${policy}`, `finalizeExit, ${n} assets`);

interface Item { who: "user" | "platform"; label: string; gas: number; note?: string }
interface Scenario { title: string; items: Item[] }

const upgradeNs = [100, 1000, 10000];
const scenarios: Scenario[] = [
  { title: "Onboarding one user", items: [
    { who: "user", label: "registerUser", gas: life("registerUser") },
    { who: "platform", label: "approveUser", gas: life("approveUser") },
  ] },
  { title: "One asset", items: [
    { who: "user", label: "createAsset (32-character name)", gas: life("createAsset (name 32 chars)") },
    { who: "platform", label: "approveAsset", gas: life("approveAsset") },
    { who: "user", label: "transferAsset (per hop)", gas: life("transferAsset") },
    { who: "user", label: "setAssetVisibility", gas: life("setAssetVisibility") },
    { who: "user", label: "setRecordHidden (per record)", gas: life("setRecordHidden") },
  ] },
  { title: "Exit, paid by the platform, free for the user", items: [
    { who: "platform", label: "schedule the signed exit (exitUser)", gas: schedule, note: "once per exit, whatever the number of assets" },
    ...["BURN", "TRANSFER_TO_SYSTEM"].flatMap(policy => [0, 1, 10, 25].map(n => ({
      who: "platform" as const,
      label: `${policy}, ${n} assets: schedule + finalizeExit + recordErasureProof`,
      gas: schedule + finalize(n, policy) + proof,
    }))),
    { who: "user", label: "cancelExit (only if the user cancels)", gas: gas("exit/window", "cancelExit") },
  ] },
  { title: "Upgrade governance", items: [
    { who: "platform", label: "announce + execute, MAINTENANCE", gas: gov("announce (MAINTENANCE)") + gov("execute (MAINTENANCE)") },
    { who: "platform", label: "announce + execute, BUSINESS", gas: gov("announce (BUSINESS)") + gov("execute (BUSINESS)") },
    { who: "user", label: "approve after a BUSINESS upgrade (each existing user)", gas: gov("approve, first time") },
    ...upgradeNs.map(n => ({
      who: "user" as const,
      label: `all ${n.toLocaleString("en-US")} existing users approving`,
      gas: n * gov("approve, first time"),
      note: "paid by the users together",
    })),
  ] },
  { title: "One-off deployment", items: [
    { who: "platform", label: "implementation", gas: gas("deployment", "Implementation") },
    { who: "platform", label: "proxy + initialize", gas: gas("deployment", "ERC-1967 proxy + initialize") },
    { who: "platform", label: "UpgradeGate + setUpgradeGate", gas: gov("UpgradeGate deployment") + gov("setUpgradeGate") },
  ] },
];

const money = (g: number, price: number) => {
  const usd = g * price * 1e-9 * ethUsd;
  return usd >= 100 ? `$${usd.toFixed(0)}` : usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`;
};

const out: string[] = [
  `# Cost model: ${label}`,
  "",
  `Gas is measured (benchmark/results/${label}.json). Prices are assumptions: ${gwei.join(", ")} gwei and ${ethUsd} USD per ETH. A rollup or an app chain would be far cheaper, and gas is only part of the cost of running the off-chain layers.`,
  "",
];
for (const s of scenarios) {
  out.push(
    `## ${s.title}`,
    "",
    `| Operation | Paid by | Gas | ${gwei.map(g => `${g} gwei`).join(" | ")} | Note |`,
    `|---|---|---:|${gwei.map(() => "---:").join("|")}|---|`,
  );
  for (const i of s.items) {
    out.push(`| ${i.label} | ${i.who} | ${i.gas.toLocaleString("en-US")} | ${gwei.map(g => money(i.gas, g)).join(" | ")} | ${i.note ?? ""} |`);
  }
  out.push("");
}
fs.writeFileSync(path.join(dir, `cost-${label}.md`), out.join("\n"));
console.log(`Wrote benchmark/results/cost-${label}.md`);
