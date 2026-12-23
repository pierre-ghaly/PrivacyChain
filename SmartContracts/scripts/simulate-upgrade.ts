/**
 * Walks the live stack through two upgrades of the registry, both made through the upgrade gate.
 *
 *   1. A maintenance upgrade (simulations/maintenance.patch): the registry gets a name getter.
 *      Nothing changes for any user, so nobody has to approve anything.
 *   2. A business upgrade (simulations/business.patch): a new asset is active at once, without the
 *      administrator's approval. Every user must approve this change before the key service serves
 *      their data again. Carol does not approve and leaves instead: her exit needs no approval.
 *
 * The real contract is never modified. Each version is built in a temporary copy under .simulation/
 * from the current sources plus the patches, then installed on the running chain through the gate.
 *
 * Needs a fresh chain that mines a block every second, a short gate delay, no seeding and no Frontend:
 *   UPGRADE_DELAY_SECONDS=10 CI=1 scripts/dev-up.sh --no-seed --no-frontend    (from the repo root)
 *   npm run simulate-upgrade                                                   (from SmartContracts)
 *
 * Writes a readable transcript to stdout and the same facts to benchmark/results/upgrade-simulation.json.
 */
import { ethers } from "ethers";
import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const L2 = process.env.L2_URL ?? "http://127.0.0.1:3001";
const MNEMONIC = "test test test test test test test test test test test junk";
const ROOT = path.resolve(__dirname, "..");

const deployment = JSON.parse(fs.readFileSync(path.resolve(ROOT, "..", "shared", "deployments", "localhost.json"), "utf8"));
const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 });
provider.pollingInterval = 100;

const account = (i: number) =>
  ethers.HDNodeWallet.fromMnemonic(ethers.Mnemonic.fromPhrase(MNEMONIC), `m/44'/60'/0'/0/${i}`).connect(provider);
const registryFor = (w: ethers.Signer) =>
  new ethers.Contract(deployment.contracts.AssetRegistry.address, deployment.contracts.AssetRegistry.abi, w);
const gateFor = (w: ethers.Signer) =>
  new ethers.Contract(deployment.contracts.UpgradeGate.address, deployment.contracts.UpgradeGate.abi, w);

// The deployment file lists the functions of the first version only.
const nameGetter = new ethers.Contract(deployment.contracts.AssetRegistry.address, ["function registryName() view returns (string)"], provider);

const deployer = account(0);
const admin = account(19);
const alice = account(1), bob = account(2), carol = account(3);
const adminReg = registryFor(admin), adminGate = gateFor(admin);

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const say = (msg: string) => console.log(`   ${msg}`);
function step(title: string) { console.log(`\n── ${title} ${"─".repeat(Math.max(0, 70 - title.length))}`); }

interface TxFact { actor: string; call: string; block: number; timestamp: number; gasUsed: string }
const trace: TxFact[] = [];
const facts: Record<string, any> = {};
let currentStep = "";

const blockTime = async (n: number) => Number((await provider.getBlock(n))!.timestamp);
const nowChain = async () => Number((await provider.getBlock("latest"))!.timestamp);

async function mined(actor: string, call: string, pending: Promise<ethers.TransactionResponse>): Promise<ethers.TransactionReceipt> {
  const receipt = (await (await pending).wait())!;
  const ts = await blockTime(receipt.blockNumber);
  trace.push({ actor, call, block: receipt.blockNumber, timestamp: ts, gasUsed: receipt.gasUsed.toString() });
  say(`${actor.padEnd(6)} ${call.padEnd(36)} block ${receipt.blockNumber}  t=${ts}  gas ${receipt.gasUsed}`);
  return receipt;
}

function eventArg(c: ethers.Contract, receipt: ethers.TransactionReceipt, name: string, arg: string): any {
  for (const log of receipt.logs) {
    try {
      const parsed = c.interface.parseLog(log);
      if (parsed?.name === name) return parsed.args[arg];
    } catch { /* log of another contract */ }
  }
  throw new Error(`event ${name} not found`);
}

async function login(w: ethers.HDNodeWallet): Promise<Record<string, string>> {
  const { message } = (await (await fetch(`${L2}/auth/nonce?address=${w.address}`)).json()) as { message: string };
  const signature = await w.signMessage(message);
  return { Authorization: `${w.address} ${signature}`, "Content-Type": "application/json" };
}

async function store(headers: Record<string, string>, txId: string, dataType: string, data: unknown) {
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`${L2}/l3/store`, { method: "POST", headers, body: JSON.stringify({ txId, dataType, data }) });
    if (r.status !== 403) {
      if (!r.ok) throw new Error(`store ${r.status}: ${await r.text()}`);
      return;
    }
    await sleep(100);
  }
  throw new Error("key service did not derive the key in time");
}

async function read(headers: Record<string, string>, txId: string, dataType: string): Promise<{ status: number; body: any }> {
  const r = await fetch(`${L2}/l3/data/${txId}?dataType=${dataType}`, { headers });
  return { status: r.status, body: await r.json().catch(() => null) };
}

async function readUntil(headers: Record<string, string>, txId: string, dataType: string, status: number) {
  const started = Date.now();
  for (let i = 0; i < 300; i++) {
    const r = await read(headers, txId, dataType);
    if (r.status === status) return { ...r, waitedMs: Date.now() - started };
    await sleep(100);
  }
  throw new Error(`never got HTTP ${status} for txId ${txId}`);
}

// The exit is signed off-chain and submitted by the key service, so it costs the user nothing.
async function signExit(w: ethers.HDNodeWallet): Promise<{ deadline: number; signature: string }> {
  const { chainId } = await provider.getNetwork();
  const deadline = (await nowChain()) + 3600;
  const nonce: bigint = await adminReg.exitCancellations(w.address);
  const signature = await w.signTypedData(
    { name: "PrivacyChain AssetRegistry", version: "1", chainId, verifyingContract: deployment.contracts.AssetRegistry.address },
    { ExitRequest: [{ name: "user", type: "address" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" }] },
    { user: w.address, deadline, nonce },
  );
  return { deadline, signature };
}

async function waitUntilChainTime(ts: number) {
  while ((await nowChain()) < ts) await sleep(250);
}

// ---------------------------------------------------------------------------------------------
// A version is the current sources plus the named patches, built in its own temporary project.
// ---------------------------------------------------------------------------------------------
const IMPL_SCRIPT = `
import { ethers, upgrades } from "hardhat";
async function main() {
  const factory = await ethers.getContractFactory("AssetRegistry");
  const impl = await upgrades.prepareUpgrade(process.env.PROXY_ADDRESS!, factory, { kind: "uups" });
  const code = await ethers.provider.getCode(impl as string);
  console.log("IMPLEMENTATION=" + impl);
  console.log("BYTES=" + (code.length - 2) / 2);
}
main().catch(e => { console.error(e); process.exit(1); });
`;

function build(name: string, patches: string[]): { implementation: string; bytes: number } {
  const dir = path.join(ROOT, ".simulation", name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  for (const f of ["hardhat.config.ts", "tsconfig.json", "package.json"]) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.cpSync(path.join(ROOT, "contracts"), path.join(dir, "contracts"), { recursive: true });
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "scripts", "impl.ts"), IMPL_SCRIPT);
  for (const p of patches) execSync(`patch -p1 < "${path.join(ROOT, "simulations", p)}"`, { cwd: dir, stdio: "pipe" });
  const out = execSync("npx hardhat run scripts/impl.ts --network localhost", {
    cwd: dir, env: { ...process.env, PROXY_ADDRESS: deployment.contracts.AssetRegistry.address }, stdio: ["ignore", "pipe", "pipe"],
  }).toString();
  const implementation = /IMPLEMENTATION=(0x[0-9a-fA-F]{40})/.exec(out)![1];
  const bytes = Number(/BYTES=(\d+)/.exec(out)![1]);
  return { implementation, bytes };
}

async function upgrade(label: string, category: 0 | 1, implementation: string) {
  const announced = await mined("Admin", `propose(${label})`, adminGate.propose(implementation, "0x", category));
  const id = eventArg(adminGate, announced, "UpgradeAnnounced", "id") as bigint;
  const executableAt = Number(eventArg(adminGate, announced, "UpgradeAnnounced", "executableAt"));
  let early = "";
  try { await adminGate.execute.staticCall(id, "0x"); early = "accepted"; }
  catch (e: any) { early = e.reason ?? e.shortMessage ?? String(e); }
  say(`Admin tries to execute at once: refused ("${early}")`);
  await waitUntilChainTime(executableAt);
  const executed = await mined("Admin", `execute(${id})`, adminGate.execute(id, "0x"));
  return {
    proposalId: Number(id), announcedBlock: announced.blockNumber, announcedAt: await blockTime(announced.blockNumber),
    executableAt, executedBlock: executed.blockNumber, executedAt: await blockTime(executed.blockNumber),
    earlyExecute: early, announceGas: announced.gasUsed.toString(), executeGas: executed.gasUsed.toString(),
  };
}

async function main() {
  try { await fetch(`${L2}/health`); } catch { throw new Error(`Key service not reachable at ${L2}. Start the stack first.`); }
  const delay = Number(await adminGate.minDelay());
  if (delay > 60) throw new Error(`The gate delay is ${delay} s. Start the stack with UPGRADE_DELAY_SECONDS=10.`);
  const ADMIN_ROLE = ethers.id("ADMIN_ROLE");
  if (!(await adminReg.hasRole(ADMIN_ROLE, admin.address))) await (await registryFor(deployer).grantRole(ADMIN_ROLE, admin.address)).wait();
  const aliceReg = registryFor(alice), bobReg = registryFor(bob);
  const aliceGate = gateFor(alice), bobGate = gateFor(bob);
  const proxy = deployment.contracts.AssetRegistry.address;
  facts.gateDelaySeconds = delay;
  facts.proxy = proxy;

  step("0. Starting point: Alice, Bob and Carol are registered, Alice owns PC001");
  currentStep = "setup";
  await mined("Admin", "setExitPolicy(8, 3)", adminReg.setExitPolicy(8, 3));
  const regTx: Record<string, string> = {};
  for (const [n, w] of [["Alice", alice], ["Bob", bob], ["Carol", carol]] as const) {
    const r = await mined(n, "registerUser()", registryFor(w).registerUser());
    regTx[n] = eventArg(adminReg, r, "UserRegistered", "transactionId").toString();
    await mined("Admin", `approveUser(${n})`, adminReg.approveUser(w.address));
  }
  const A = await login(alice), B = await login(bob), C = await login(carol);
  const c1 = await mined("Alice", 'createAsset("PC001")', aliceReg.createAsset("PC001"));
  const asset1 = eventArg(aliceReg, c1, "AssetCreated", "assetId").toString();
  const tx1 = eventArg(aliceReg, c1, "AssetCreated", "transactionId").toString();
  const a1 = await mined("Admin", `approveAsset(${asset1})`, adminReg.approveAsset(asset1));
  await store(A, tx1, "ASSET_METADATA", { name: "Plot-0042" });
  const bobTx = regTx.Bob, carolTx = regTx.Carol;
  await store(B, bobTx, "USER_PII", { name: "Bob Example" });
  await store(C, carolTx, "USER_PII", { name: "Carol Example" });
  facts.v1 = { createGas: c1.gasUsed.toString(), approveGas: a1.gasUsed.toString() };
  facts.epochStart = Number(await adminGate.upgradeEpoch());
  const before = await read(A, tx1, "ASSET_METADATA");
  say(`Alice reads PC001: HTTP ${before.status}. Upgrade epoch ${facts.epochStart}. isCurrent(Alice) = ${await adminGate.isCurrent(alice.address)}`);
  let nameBefore = "reverts";
  try { await nameGetter.registryName(); nameBefore = "answers"; } catch { /* function does not exist yet */ }
  say(`registryName() on the current contract: ${nameBefore}`);
  const implBefore = await provider.getStorage(proxy, "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
  facts.start = { aliceReadStatus: before.status, nameGetter: nameBefore, implementation: ethers.getAddress("0x" + implBefore.slice(26)) };

  // ---------------------------------------------------------------------------------------------
  step("1. Maintenance upgrade: the registry gets a name");
  const m = build("maintenance", ["maintenance.patch"]);
  say(`Built from the current sources plus maintenance.patch: ${m.bytes} bytes (limit 24576)`);
  const mu = await upgrade("maintenance", 0, m.implementation);
  const afterM = await read(A, tx1, "ASSET_METADATA");
  const nameAfter = await nameGetter.registryName();
  say(`registryName() now answers "${nameAfter}"`);
  say(`Upgrade epoch ${await adminGate.upgradeEpoch()}, isCurrent(Alice) = ${await adminGate.isCurrent(alice.address)}, Alice reads PC001: HTTP ${afterM.status}`);
  facts.maintenance = {
    ...mu, bytes: m.bytes, implementation: m.implementation, nameGetter: nameAfter,
    epochAfter: Number(await adminGate.upgradeEpoch()), aliceCurrent: await adminGate.isCurrent(alice.address), aliceReadStatus: afterM.status,
  };

  // ---------------------------------------------------------------------------------------------
  step("2. Before the business upgrade: Alice creates PC002 and it waits for approval");
  const c2 = await mined("Alice", 'createAsset("PC002")', aliceReg.createAsset("PC002"));
  const asset2 = eventArg(aliceReg, c2, "AssetCreated", "assetId").toString();
  const tx2 = eventArg(aliceReg, c2, "AssetCreated", "transactionId").toString();
  facts.v1PendingCreateGas = c2.gasUsed.toString();

  step("3. Business upgrade: a new asset is active at once");
  const b = build("business", ["maintenance.patch", "business.patch"]);
  say(`Built from the current sources plus both patches: ${b.bytes} bytes (limit 24576)`);
  const bu = await upgrade("business", 1, b.implementation);
  const epoch = Number(await adminGate.upgradeEpoch());
  say(`Upgrade epoch is now ${epoch}. isCurrent(Alice) = ${await adminGate.isCurrent(alice.address)}, isCurrent(Bob) = ${await adminGate.isCurrent(bob.address)}, isCurrent(Carol) = ${await adminGate.isCurrent(carol.address)}`);
  const aliceLocked = await readUntil(A, tx1, "ASSET_METADATA", 423);
  const bobLocked = await readUntil(B, bobTx, "USER_PII", 423);
  const carolLocked = await readUntil(C, carolTx, "USER_PII", 423);
  say(`Alice reads PC001: HTTP ${aliceLocked.status} (${aliceLocked.body?.code}). Bob reads his data: HTTP ${bobLocked.status}`);
  const aliceApprove = await mined("Alice", "gate.approve()", aliceGate.approve());
  const aliceBack = await readUntil(A, tx1, "ASSET_METADATA", 200);
  const bobStill = await read(B, bobTx, "USER_PII");
  say(`Alice approved. She reads PC001: HTTP ${aliceBack.status}. Bob has not approved yet: HTTP ${bobStill.status}`);
  const bobApprove = await mined("Bob", "gate.approve()", bobGate.approve());
  const bobBack = await readUntil(B, bobTx, "USER_PII", 200);
  say(`Bob approved. He reads his data: HTTP ${bobBack.status}`);
  facts.business = {
    ...bu, bytes: b.bytes, implementation: b.implementation, epochAfter: epoch,
    aliceLockedStatus: aliceLocked.status, bobLockedStatus: bobLocked.status, carolLockedStatus: carolLocked.status, lockCode: aliceLocked.body?.code,
    aliceApprovedBlock: aliceApprove.blockNumber, aliceApprovedAt: await blockTime(aliceApprove.blockNumber), aliceApproveGas: aliceApprove.gasUsed.toString(),
    aliceBackStatus: aliceBack.status, bobWhileUnapprovedStatus: bobStill.status,
    bobApprovedBlock: bobApprove.blockNumber, bobApprovedAt: await blockTime(bobApprove.blockNumber), bobBackStatus: bobBack.status,
  };

  step("4. Carol does not approve the upgrade and leaves");
  const exitSigned = await signExit(carol);
  const exitRes = await fetch(`${L2}/exit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ user: carol.address, deadline: String(exitSigned.deadline), signature: exitSigned.signature }) });
  const exitBody = (await exitRes.json()) as any;
  if (!exitRes.ok) throw new Error(`exit refused: HTTP ${exitRes.status} ${JSON.stringify(exitBody)}`);
  const exitReceipt = (await provider.waitForTransaction(exitBody.txHash))!;
  const exitBlock = exitReceipt.blockNumber, exitAt = await blockTime(exitBlock);
  say(`Carol's signed exit is accepted although she is locked: HTTP ${exitRes.status}, block ${exitBlock}, t=${exitAt}`);
  const finalized = adminReg.filters.UserExitCompleted(carol.address);
  let finalBlock = 0;
  for (let i = 0; i < 600 && !finalBlock; i++) {
    const ev = await adminReg.queryFilter(finalized, exitBlock);
    if (ev.length) finalBlock = ev[0].blockNumber; else await sleep(250);
  }
  if (!finalBlock) throw new Error("Carol's exit was not finalised in time");
  let proof = ethers.ZeroHash;
  for (let i = 0; i < 300 && proof === ethers.ZeroHash; i++) { proof = await adminReg.getErasureProof(carol.address); if (proof === ethers.ZeroHash) await sleep(200); }
  const proofEv = await adminReg.queryFilter(adminReg.filters.ErasureProofRecorded(carol.address), finalBlock);
  const proofBlock = proofEv[0].blockNumber;
  const carolUser = await adminReg.users(carol.address);
  say(`finalizeExit in block ${finalBlock}, erasure attestation in block ${proofBlock}: ${proof}`);
  say(`Carol is active: ${carolUser.isActive}, current for the upgrade: ${await adminGate.isCurrent(carol.address)}`);
  facts.carolExit = {
    requestStatus: exitRes.status, requestBlock: exitBlock, requestAt: exitAt, finalizeBlock: finalBlock,
    finalizeAt: await blockTime(finalBlock), attestationBlock: proofBlock, proof, stillActive: carolUser.isActive,
    current: await adminGate.isCurrent(carol.address),
  };

  step("5. After the business upgrade");
  const c3 = await mined("Alice", 'createAsset("PC003")', aliceReg.createAsset("PC003"));
  const asset3 = eventArg(aliceReg, c3, "AssetCreated", "assetId").toString();
  const approvedAtOnce = eventArg(aliceReg, c3, "AssetApproved", "assetId").toString();
  const status3 = (await aliceReg.assets(asset3)).status;
  say(`PC003 was created and approved in the same transaction (AssetApproved for asset ${approvedAtOnce}), status ${status3}`);
  let again = "accepted";
  try { await adminReg.approveAsset.staticCall(asset3); } catch (e: any) { again = e.reason ?? e.shortMessage ?? String(e); }
  say(`Admin tries to approve PC003 again: refused ("${again}")`);
  const a2 = await mined("Admin", `approveAsset(${asset2})`, adminReg.approveAsset(asset2));
  say(`PC002 was still waiting at the upgrade, so the administrator can approve it with the old function`);
  facts.v2 = { createAndApproveGas: c3.gasUsed.toString(), approveAgainRefusal: again, pendingAssetApproveGas: a2.gasUsed.toString(), pendingAssetApprovedBlock: a2.blockNumber };
  facts.assets = { pc001: asset1, pc002: asset2, pc003: asset3 };

  const out = path.resolve(ROOT, "benchmark", "results", "upgrade-simulation.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ date: new Date().toISOString(), facts, trace }, null, 2));
  say(`\nWrote ${path.relative(process.cwd(), out)}`);
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
