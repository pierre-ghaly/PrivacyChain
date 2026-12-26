/**
 * On-chain gas benchmark. Runs entirely on the in-process Hardhat network, no
 * running stack needed.
 *
 *   npx hardhat run benchmark/gas.ts                 # all scenarios
 *   BENCH_ONLY=exit npx hardhat run benchmark/gas.ts # scenarios whose name contains "exit"
 *   BENCH_LABEL=baseline ...                         # output file name (default "current")
 *
 * Gas is deterministic for a given contract build, so a single run per
 * scenario is enough. Output: results/<label>.{json,md,csv}.
 */
import { ethers, network, config, upgrades } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { execSync } from "child_process";
import { deploySystem, gasOf, isolated, onboard, giveAssets, linearFit, Row, System } from "./lib";

type Scenario = (sys: System) => Promise<Row[]>;

const EXIT_SIZES = [0, 1, 5, 10, 25, 50, 100];
// Per-transaction gas cap enforced by the hardhat network under the osaka hardfork.
const TX_GAS_CAP = 16_777_216;
const HISTORY_HOPS = [1, 5, 10, 25, 50];
const POLICIES = [
  { id: 2, name: "BURN" },
  { id: 0, name: "TRANSFER_TO_SYSTEM" },
  { id: 1, name: "TRANSFER_TO_USER" },
];

const scenarios: Record<string, Scenario> = {
  async deployment(sys) {
    return [
      { group: "deployment", label: "Implementation", gas: sys.implDeployGas, note: `${sys.implSizeBytes} bytes` },
      { group: "deployment", label: "ERC-1967 proxy + initialize", gas: sys.proxyDeployGas },
    ];
  },

  async lifecycle(sys) {
    const { registry, admin, users } = sys;
    const [alice, bob] = users;
    const rows: Row[] = [];
    const add = (label: string, gas: number, note?: string) => rows.push({ group: "lifecycle", label, gas, note });

    add("registerUser", await gasOf(registry.connect(alice).registerUser()));
    await registry.connect(bob).registerUser();
    add("approveUser", await gasOf(registry.connect(admin).approveUser(alice.address)));
    await registry.connect(admin).approveUser(bob.address);

    const carol = users[2];
    await registry.connect(carol).registerUser();
    add("rejectUser", await gasOf(registry.connect(admin).rejectUser(carol.address)));

    add("setVisibility", await gasOf(registry.connect(alice).setVisibility(true, true)));
    add("setInactivePolicy (BURN)", await gasOf(registry.connect(alice).setInactivePolicy(2, ethers.ZeroAddress)));
    add("setInactivePolicy (TRANSFER_TO_USER)", await gasOf(registry.connect(alice).setInactivePolicy(1, bob.address)));
    await registry.connect(alice).setInactivePolicy(2, ethers.ZeroAddress);

    for (const len of [8, 32, 128]) {
      add(`createAsset (name ${len} chars)`, await gasOf(registry.connect(alice).createAsset("x".repeat(len))), `${len} chars`);
    }
    const a0 = (await registry.nextAssetId()) - 3n;
    add("approveAsset", await gasOf(registry.connect(admin).approveAsset(a0)));
    add("rejectAsset", await gasOf(registry.connect(admin).rejectAsset(a0 + 1n)));
    add("setAssetVisibility", await gasOf(registry.connect(alice).setAssetVisibility(a0, true)));
    add("transferAsset", await gasOf(registry.connect(alice).transferAsset(a0, bob.address)));
    add("setRecordHidden", await gasOf(registry.connect(alice).setRecordHidden(a0, 1, true)));

    await registry.connect(admin).approveAsset(a0 + 2n);
    add("requestFinancialAssertion (valuation)", await gasOf(registry.connect(alice).requestFinancialAssertion(a0 + 2n, ethers.ZeroAddress)));
    const valTx = (await registry.nextTransactionId()) - 1n;
    add("decideFinancialAssertion (approve)", await gasOf(registry.connect(admin).decideFinancialAssertion(valTx, true)));

    add("requestFinancialAssertion (sale price)", await gasOf(registry.connect(alice).requestFinancialAssertion(a0 + 2n, bob.address)));
    const saleTx = (await registry.nextTransactionId()) - 1n;
    add("confirmFinancialAssertion (seller)", await gasOf(registry.connect(alice).confirmFinancialAssertion(saleTx)));
    add("confirmFinancialAssertion (buyer)", await gasOf(registry.connect(bob).confirmFinancialAssertion(saleTx)));
    add("decideFinancialAssertion (sale, approve)", await gasOf(registry.connect(admin).decideFinancialAssertion(saleTx, true)));

    add("setDefaultAssetVisibility", await gasOf(registry.connect(admin).setDefaultAssetVisibility(true)));
    add("setExplorerAccessMode", await gasOf(registry.connect(admin).setExplorerAccessMode(1)));
    return rows;
  },

  // Exit gas against the number of assets held, per disposition.
  async exit(sys) {
    const rows: Row[] = [];
    for (const policy of POLICIES) {
      const points: { n: number; gas: number }[] = [];
      for (const n of EXIT_SIZES) {
        const row = await isolated(async (): Promise<Row> => {
          const user = sys.users[0];
          const beneficiary = sys.users[1];
          await onboard(sys, user);
          await onboard(sys, beneficiary);
          await sys.registry.connect(user).setInactivePolicy(policy.id, policy.id === 1 ? beneficiary.address : ethers.ZeroAddress);
          await giveAssets(sys, user, n);
          try {
            const gas = await gasOf(sys.registry.connect(user).requestExit());
            return { group: `exit/${policy.name}`, label: `requestExit, ${n} assets`, n, gas };
          } catch (e: any) {
            return { group: `exit/${policy.name}`, label: `requestExit, ${n} assets`, n, gas: null, note: `out of gas at the ${TX_GAS_CAP.toLocaleString("en-US")} per-transaction cap` };
          }
        });
        rows.push(row);
        if (row.gas !== null) points.push({ n, gas: row.gas });
      }
      const fit = linearFit(points);
      rows.push({
        group: `exit/${policy.name}`,
        label: "linear fit",
        gas: Math.round(fit.base),
        note: `base ${Math.round(fit.base)} + ${Math.round(fit.perUnit)} per asset, R2 ${fit.r2.toFixed(4)}`,
      });
      const maxN = Math.floor((TX_GAS_CAP - fit.base) / fit.perUnit);
      rows.push({
        group: `exit/${policy.name}`,
        label: "max assets in one exit (predicted from fit)",
        n: maxN,
        gas: null,
        note: `${maxN} assets under the ${TX_GAS_CAP.toLocaleString("en-US")} gas cap`,
      });
    }
    // Platform-paid signed exit: the user signs for free, the admin submits.
    // Platform cost per erasure = exitUser + recordErasureProof.
    for (const n of EXIT_SIZES) {
      rows.push(await isolated(async (): Promise<Row> => {
        const user = sys.users[0];
        await onboard(sys, user);
        await giveAssets(sys, user, n);
        const deadline = BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
        const sig = await user.signTypedData(
          { name: "PrivacyChain AssetRegistry", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await sys.registry.getAddress() },
          { ExitRequest: [{ name: "user", type: "address" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" }] },
          { user: user.address, deadline, nonce: 0n },
        );
        const gas = await gasOf(sys.registry.connect(sys.service).exitUser(user.address, deadline, sig));
        return { group: "exit/signed (platform-paid, BURN)", label: `exitUser, ${n} assets`, n, gas };
      }));
    }
    for (const n of [0, 10]) {
      rows.push(await isolated(async (): Promise<Row> => {
        const user = sys.users[0];
        await onboard(sys, user);
        await giveAssets(sys, user, n);
        await network.provider.send("evm_increaseTime", [366 * 24 * 3600]);
        await network.provider.send("evm_mine");
        const gas = await gasOf(sys.registry.connect(sys.service).exitUser(user.address, 0, "0x"));
        return { group: "exit/inactivity (platform-paid, BURN)", label: `exitUser (inactivity proof), ${n} assets`, n, gas };
      }));
    }
    // Exit window: scheduling, finalising and cancelling are separate transactions.
    rows.push(await isolated(async () => ({
      group: "exit/window", label: "setExitPolicy",
      gas: await gasOf(sys.registry.connect(sys.admin).setExitPolicy(30 * 24 * 3600, 3)),
    })));
    for (const n of [0, 10]) {
      rows.push(await isolated(async (): Promise<Row> => {
        const user = sys.users[0];
        await onboard(sys, user);
        await giveAssets(sys, user, n);
        await sys.registry.connect(sys.admin).setExitPolicy(10 * 24 * 3600, 3);
        const schedule = await gasOf(sys.registry.connect(user).requestExit());
        await network.provider.send("evm_increaseTime", [10 * 24 * 3600]);
        await network.provider.send("evm_mine");
        const finalize = await gasOf(sys.registry.connect(sys.service).finalizeExit(user.address));
        return { group: "exit/window", label: `requestExit (schedule), then finalizeExit (BURN), ${n} assets`, n, gas: finalize, note: `schedule ${schedule}, finalize ${finalize}` };
      }));
    }
    // Platform-paid path with a window: signed scheduling, then finalizeExit per disposition and size.
    const signedTypes = { ExitRequest: [{ name: "user", type: "address" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" }] };
    for (const policy of POLICIES) {
      for (const n of [0, 1, 10, 25]) {
        rows.push(await isolated(async (): Promise<Row> => {
          const user = sys.users[0];
          const beneficiary = sys.users[1];
          await onboard(sys, user);
          await onboard(sys, beneficiary);
          await sys.registry.connect(user).setInactivePolicy(policy.id, policy.id === 1 ? beneficiary.address : ethers.ZeroAddress);
          await giveAssets(sys, user, n);
          await sys.registry.connect(sys.admin).setExitPolicy(10 * 24 * 3600, 3);
          const deadline = BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
          const sig = await user.signTypedData(
            { name: "PrivacyChain AssetRegistry", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await sys.registry.getAddress() },
            signedTypes,
            { user: user.address, deadline, nonce: 0n },
          );
          const schedule = await gasOf(sys.registry.connect(sys.service).exitUser(user.address, deadline, sig));
          await network.provider.send("evm_increaseTime", [10 * 24 * 3600]);
          await network.provider.send("evm_mine");
          const finalize = await gasOf(sys.registry.connect(sys.service).finalizeExit(user.address));
          return { group: `exit/window/${policy.name}`, label: `finalizeExit, ${n} assets`, n, gas: finalize, note: `signed schedule ${schedule}` };
        }));
      }
    }
    rows.push(await isolated(async (): Promise<Row> => {
      const user = sys.users[0];
      await onboard(sys, user);
      await sys.registry.connect(sys.admin).setExitPolicy(10 * 24 * 3600, 3);
      await sys.registry.connect(user).requestExit();
      return { group: "exit/window", label: "cancelExit", gas: await gasOf(sys.registry.connect(user).cancelExit()) };
    }));
    rows.push(await isolated(async () => {
      const user = sys.users[0];
      await onboard(sys, user);
      await sys.registry.connect(user).requestExit();
      const gas = await gasOf(sys.registry.connect(sys.service).recordErasureProof(user.address, ethers.keccak256("0x01"), 1));
      return { group: "exit", label: "recordErasureProof", gas };
    }));
    return rows;
  },

  // Cost of each ownership hop, and of reading the provenance chain back.
  async provenance(sys) {
    const rows: Row[] = [];
    await isolated(async () => {
      const [a, b] = sys.users;
      await onboard(sys, a);
      await onboard(sys, b);
      await sys.registry.connect(a).setVisibility(false, true);
      await sys.registry.connect(b).setVisibility(false, true);
      const [id] = await giveAssets(sys, a, 1);
      let holder = a;
      let other = b;
      for (let hop = 1; hop <= Math.max(...HISTORY_HOPS); hop++) {
        const gas = await gasOf(sys.registry.connect(holder).transferAsset(id, other.address));
        [holder, other] = [other, holder];
        if (hop === 1 || hop === 10 || hop === 50) {
          rows.push({ group: "provenance", label: `transferAsset, hop ${hop}`, n: hop, gas });
        }
        if (HISTORY_HOPS.includes(hop)) {
          const view = await sys.registry.getAssetHistory.estimateGas(id);
          rows.push({ group: "provenance", label: `getAssetHistory (view), ${hop} hops`, n: hop, gas: Number(view), note: "eth_estimateGas" });
        }
      }
    });
    return rows;
  },

  // Upgrade governance: deploying and wiring the gate, announcing and executing an upgrade, and each user's approval.
  async governance(sys) {
    const rows: Row[] = [];
    const DELAY = 2 * 24 * 3600;
    const Gate = await ethers.getContractFactory("UpgradeGate");
    const currentImpl = await upgrades.erc1967.getImplementationAddress(await sys.registry.getAddress());
    const gate: any = await Gate.deploy(await sys.registry.getAddress(), DELAY, currentImpl);
    const deployGas = Number((await gate.deploymentTransaction()!.wait())!.gasUsed);
    const gateSize = ((await ethers.provider.getCode(await gate.getAddress())).length - 2) / 2;
    rows.push({ group: "governance", label: "UpgradeGate deployment", gas: deployGas, note: `${gateSize} bytes` });
    rows.push({ group: "governance", label: "setUpgradeGate", gas: await gasOf(sys.registry.connect(sys.admin).setUpgradeGate(await gate.getAddress())) });
    rows.push({ group: "governance", label: "registerUser (gate set)", gas: await gasOf(sys.registry.connect(sys.users[1]).registerUser()), note: "includes the gate's registration notice" });
    for (const [name, category] of [["MAINTENANCE", 0], ["BUSINESS", 1]] as const) {
      const impl = await (await ethers.getContractFactory("AssetRegistry")).deploy();
      await impl.waitForDeployment();
      const id = (await gate.proposalCount()) + 1n;
      rows.push({ group: "governance", label: `announce (${name})`, gas: await gasOf(gate.connect(sys.admin).propose(await impl.getAddress(), "0x", category)) });
      await ethers.provider.send("evm_increaseTime", [DELAY + 1]);
      await ethers.provider.send("evm_mine", []);
      rows.push({ group: "governance", label: `execute (${name})`, gas: await gasOf(gate.connect(sys.admin).execute(id, "0x")) });
    }
    const user = sys.users[0];
    const first = await gasOf(gate.connect(user).approve());
    rows.push({ group: "governance", label: "approve, first time", gas: first, note: "one per user after each BUSINESS upgrade" });
    await gate.connect(sys.admin).propose(await (await (await ethers.getContractFactory("AssetRegistry")).deploy()).getAddress(), "0x", 1);
    await ethers.provider.send("evm_increaseTime", [DELAY + 1]);
    await ethers.provider.send("evm_mine", []);
    await gate.connect(sys.admin).execute(await gate.proposalCount(), "0x");
    rows.push({ group: "governance", label: "approve, repeat after a later BUSINESS upgrade", gas: await gasOf(gate.connect(user).approve()) });
    return rows;
  },
};

function gitInfo() {
  try {
    const commit = execSync("git rev-parse --short HEAD", { cwd: __dirname }).toString().trim();
    const dirty = execSync("git status --porcelain -- ..", { cwd: __dirname }).toString().trim().length > 0;
    return { commit, dirty };
  } catch {
    return { commit: "unknown", dirty: true };
  }
}

function toMarkdown(env: any, rows: Row[]): string {
  const out: string[] = [`# Gas benchmark: ${env.label}`, "", "```json", JSON.stringify(env, null, 2), "```", ""];
  const groups = [...new Set(rows.map(r => r.group))];
  for (const g of groups) {
    out.push(`## ${g}`, "", "| Operation | Gas | Note |", "|---|---:|---|");
    for (const r of rows.filter(x => x.group === g)) {
      out.push(`| ${r.label} | ${r.gas === null ? "n/a" : r.gas.toLocaleString("en-US")} | ${r.note ?? ""} |`);
    }
    out.push("");
  }
  return out.join("\n");
}

async function main() {
  const only = process.env.BENCH_ONLY;
  const label = process.env.BENCH_LABEL ?? "current";
  const rows: Row[] = [];
  const sys = await deploySystem();

  for (const [name, fn] of Object.entries(scenarios)) {
    if (only && !name.includes(only)) continue;
    console.log(`> ${name}`);
    rows.push(...(await isolated(() => fn(sys))));
  }

  const hh: any = config.networks.hardhat;
  const solc = config.solidity.compilers[0];
  const env = {
    label,
    date: new Date().toISOString(),
    ...gitInfo(),
    network: network.name,
    blockGasLimit: hh.blockGasLimit,
    hardfork: hh.hardfork,
    solc: solc.version,
    optimizer: solc.settings.optimizer,
    viaIR: !!solc.settings.viaIR,
    implSizeBytes: sys.implSizeBytes,
  };

  const dir = path.join(__dirname, "results");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${label}.json`), JSON.stringify({ env, rows }, null, 2));
  fs.writeFileSync(path.join(dir, `${label}.md`), toMarkdown(env, rows));
  fs.writeFileSync(
    path.join(dir, `${label}.csv`),
    "group,label,n,gas,note\n" + rows.map(r => [r.group, r.label, r.n ?? "", r.gas ?? "", r.note ?? ""].map(v => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n") + "\n",
  );
  console.log(`Wrote ${rows.length} rows to benchmark/results/${label}.{json,md,csv}`);
}

main().catch(e => { console.error(e); process.exit(1); });
