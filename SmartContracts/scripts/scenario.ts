/**
 * Reproducible walkthrough with a fixed cast, run against the live stack (L1 + L2 + L3).
 *
 * Cast: Alice (owner), Bob (buyer), Carol (third party), Admin (contract role).
 * Asset: "PC001" on the ledger. The readable name "Plot-0042" exists only inside the
 * encrypted metadata, which stands in for the naming rules of a real platform.
 *
 * Needs a fresh chain that mines a block every second, without seeding and without the Frontend:
 *   CI=1 scripts/dev-up.sh --no-seed --no-frontend      (from the repo root)
 *   npm run scenario                                     (from SmartContracts)
 *
 * Writes a readable transcript to stdout and the same facts to benchmark/results/scenario.json.
 */
import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const L2 = process.env.L2_URL ?? "http://127.0.0.1:3001";
const WINDOW_SECONDS = Number(process.env.SCENARIO_WINDOW ?? 8);
const MNEMONIC = "test test test test test test test test test test test junk";

const deployment = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "..", "..", "shared", "deployments", "localhost.json"), "utf8"),
);
const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 });
provider.pollingInterval = 100;

const account = (i: number) =>
  ethers.HDNodeWallet.fromMnemonic(ethers.Mnemonic.fromPhrase(MNEMONIC), `m/44'/60'/0'/0/${i}`).connect(provider);
const registryFor = (w: ethers.Signer) =>
  new ethers.Contract(deployment.contracts.AssetRegistry.address, deployment.contracts.AssetRegistry.abi, w);

// Account 0 is the deployer. The key service signs with account 18, which holds the service role.
// The scenario's administrator is a separate account holding the administrator role only.
const deployer = account(0);
const admin = account(19);
const alice = account(1), bob = account(2), carol = account(3);
const adminReg = registryFor(admin);

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const who = new Map<string, string>([
  [admin.address, "Admin"], [alice.address, "Alice"], [bob.address, "Bob"], [carol.address, "Carol"],
]);

// ---------------------------------------------------------------------------------------------
// Trace: every transaction of the run with its block, chain timestamp and gas.
// ---------------------------------------------------------------------------------------------
interface TxFact { step: string; actor: string; call: string; block: number; timestamp: number; gasUsed: string; hash: string }
const trace: TxFact[] = [];
const facts: Record<string, unknown> = {};
let currentStep = "";

function step(title: string) {
  currentStep = title;
  console.log(`\n── ${title} ${"─".repeat(Math.max(0, 70 - title.length))}`);
}
const say = (msg: string) => console.log(`   ${msg}`);

async function blockTime(n: number): Promise<number> {
  return Number((await provider.getBlock(n))!.timestamp);
}

async function mined(actor: string, call: string, pending: Promise<ethers.TransactionResponse>): Promise<ethers.TransactionReceipt> {
  const receipt = (await (await pending).wait())!;
  const ts = await blockTime(receipt.blockNumber);
  trace.push({ step: currentStep, actor, call, block: receipt.blockNumber, timestamp: ts, gasUsed: receipt.gasUsed.toString(), hash: receipt.hash });
  say(`${actor.padEnd(5)} ${call.padEnd(34)} block ${receipt.blockNumber}  t=${ts}  gas ${receipt.gasUsed}`);
  return receipt;
}

function eventArg(reg: ethers.Contract, receipt: ethers.TransactionReceipt, name: string, arg: string): any {
  for (const log of receipt.logs) {
    try {
      const parsed = reg.interface.parseLog(log);
      if (parsed?.name === name) return parsed.args[arg];
    } catch { /* log of another contract */ }
  }
  throw new Error(`event ${name} not found`);
}

// ---------------------------------------------------------------------------------------------
// Key service (L2) and storage (L3) access. Every L3 call goes through L2 with a signed session.
// ---------------------------------------------------------------------------------------------
async function login(w: ethers.Wallet | ethers.HDNodeWallet): Promise<Record<string, string>> {
  const { message } = (await (await fetch(`${L2}/auth/nonce?address=${w.address}`)).json()) as { message: string };
  const signature = await w.signMessage(message);
  return { Authorization: `${w.address} ${signature}`, "Content-Type": "application/json" };
}

// The key service derives a key a moment after the transaction is mined. Until then it answers 403.
async function store(headers: Record<string, string>, txId: string, dataType: string, data: unknown): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`${L2}/l3/store`, { method: "POST", headers, body: JSON.stringify({ txId, dataType, data }) });
    if (r.status !== 403) {
      if (!r.ok) throw new Error(`store ${r.status}: ${await r.text()}`);
      return ((await r.json()) as { cid: string }).cid;
    }
    await sleep(100);
  }
  throw new Error("key service did not derive the key in time");
}

async function read(headers: Record<string, string>, txId: string, dataType: string): Promise<{ status: number; body: any }> {
  const r = await fetch(`${L2}/l3/data/${txId}?dataType=${dataType}`, { headers });
  return { status: r.status, body: await r.json().catch(() => null) };
}

async function readUntil200(headers: Record<string, string>, txId: string, dataType: string): Promise<{ status: number; body: any }> {
  for (let i = 0; i < 200; i++) {
    const r = await read(headers, txId, dataType);
    if (r.status === 200) return r;
    await sleep(100);
  }
  throw new Error(`no data under txId ${txId}`);
}

const post = (headers: Record<string, string>, route: string, body: unknown) =>
  fetch(`${L2}${route}`, { method: "POST", headers, body: JSON.stringify(body) });

// Alice signs the exit off-chain. The signature costs her nothing and covers her cancellation count.
async function signExit(w: ethers.HDNodeWallet): Promise<{ deadline: number; signature: string; nonce: bigint }> {
  const { chainId } = await provider.getNetwork();
  const deadline = Number((await provider.getBlock("latest"))!.timestamp) + 3600;
  const nonce: bigint = await adminReg.exitCancellations(w.address);
  const signature = await w.signTypedData(
    { name: "PrivacyChain AssetRegistry", version: "1", chainId, verifyingContract: deployment.contracts.AssetRegistry.address },
    { ExitRequest: [{ name: "user", type: "address" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" }] },
    { user: w.address, deadline, nonce },
  );
  return { deadline, signature, nonce };
}

// A blanked record comes back with zero addresses and the maximum transaction id.
function label(addr: string, transactionId: bigint): string {
  if (transactionId === ethers.MaxUint256) return "(blank)";
  if (addr === ethers.ZeroAddress) return "(none)";
  return who.get(addr) ?? shortAddr(addr);
}

// What a third party sees of an asset's history.
async function historyAs(viewer: ethers.HDNodeWallet, assetId: string) {
  const h = await registryFor(viewer).getAssetHistory.staticCall(assetId);
  return h.chain.map((r: any, i: number) => ({
    index: i,
    eventType: Number(r.eventType),
    from: label(r.from, r.transactionId),
    to: label(r.to, r.transactionId),
    hidden: r.hidden as boolean,
    keyDestroyed: r.keyDestroyed as boolean,
  }));
}
const EVENT_NAMES = ["CREATED", "TRANSFERRED", "DISPOSED", "BURNED"];
function printHistory(label: string, rows: ReturnType<typeof historyAs> extends Promise<infer T> ? T : never) {
  say(label);
  for (const r of rows) {
    say(`  record ${r.index}: ${EVENT_NAMES[r.eventType] ?? r.eventType} ${r.from} -> ${r.to}  hidden=${r.hidden}  keyDestroyed=${r.keyDestroyed}`);
  }
}

async function main() {
  try { await fetch(`${L2}/health`); } catch { throw new Error(`Key service not reachable at ${L2}. Start the stack first.`); }
  const ADMIN_ROLE = ethers.id("ADMIN_ROLE");
  if (!(await adminReg.hasRole(ADMIN_ROLE, admin.address))) {
    await (await registryFor(deployer).grantRole(ADMIN_ROLE, admin.address)).wait();
  }
  const aliceReg = registryFor(alice), bobReg = registryFor(bob);
  const network = await provider.getNetwork();
  facts.chainId = Number(network.chainId);
  facts.contract = deployment.contracts.AssetRegistry.address;
  facts.windowSeconds = WINDOW_SECONDS;

  // 1. Registration and approval --------------------------------------------------------------
  step("1. Alice, Bob and Carol register, the administrator approves");
  await mined("Admin", `setExitPolicy(${WINDOW_SECONDS}, 3)`, adminReg.setExitPolicy(WINDOW_SECONDS, 3));
  let aliceRegTx = "";
  for (const [name, w] of [["Alice", alice], ["Bob", bob], ["Carol", carol]] as const) {
    const receipt = await mined(name, "registerUser()", registryFor(w).registerUser());
    if (name === "Alice") aliceRegTx = eventArg(adminReg, receipt, "UserRegistered", "transactionId").toString();
    await mined("Admin", `approveUser(${name})`, adminReg.approveUser(w.address));
  }
  for (const [name, w] of [["Alice", alice], ["Bob", bob]] as const) {
    await mined(name, "setVisibility(false, true)", registryFor(w).setVisibility(false, true));
  }
  const A = await login(alice), B = await login(bob), C = await login(carol);
  await store(A, aliceRegTx, "USER_PII", { name: "Alice Example", email: "alice@example.org" });
  say(`Alice's personal data is stored encrypted under transaction ${aliceRegTx}`);
  facts.aliceRegistrationTxId = aliceRegTx;

  // 2. Asset with a pseudoname -----------------------------------------------------------------
  step("2. Alice creates an asset; the ledger only knows its pseudoname");
  const created = await mined("Alice", 'createAsset("PC001")', aliceReg.createAsset("PC001"));
  const assetId = eventArg(aliceReg, created, "AssetCreated", "assetId").toString();
  const assetTx0 = eventArg(aliceReg, created, "AssetCreated", "transactionId").toString();
  await mined("Admin", `approveAsset(${assetId})`, adminReg.approveAsset(assetId));
  const metadataCid = await store(A, assetTx0, "ASSET_METADATA", { name: "Plot-0042", description: "Agricultural plot, 1.2 hectares", registry: "Example land registry" });
  const mine = await read(A, assetTx0, "ASSET_METADATA");
  say(`Alice reads her asset: HTTP ${mine.status}, real name "${mine.body?.data?.name}"`);
  const carolTry = await read(C, assetTx0, "ASSET_METADATA");
  say(`Carol asks for the same data: HTTP ${carolTry.status}`);

  // The administrator holds a role but no key. Each request below is one that the role used to allow.
  const D = await login(admin);
  const adminAsk = async (route: string) => (await fetch(`${L2}${route}`, { headers: D })).status;
  const adminRead = {
    retrieveByCid: await adminAsk(`/l3/retrieve/${metadataCid}?txId=${assetTx0}`),
    assetDetail: await adminAsk(`/assets/${assetId}`),
    assetList: await adminAsk("/assets"),
    personalData: await adminAsk(`/l3/data/${aliceRegTx}?dataType=USER_PII`),
  };
  say(`The administrator asks the key service for Alice's asset data by transaction: HTTP ${adminRead.retrieveByCid}`);
  say(`The administrator asks for the asset's details: HTTP ${adminRead.assetDetail}`);
  say(`The administrator asks for every asset at once: HTTP ${adminRead.assetList}`);
  say(`The administrator asks for Alice's personal data: HTTP ${adminRead.personalData}`);
  const refused = async (call: () => Promise<unknown>) => { try { await call(); return false; } catch { return true; } };
  const adminLedger = {
    exitRefused: await refused(() => adminReg.exitUser.staticCall(alice.address, 0, "0x")),
    attestationRefused: await refused(() => adminReg.recordErasureProof.staticCall(alice.address, ethers.keccak256("0x01"), 1)),
    assetListRefused: await refused(() => adminReg.getUserAssets.staticCall(alice.address)),
  };
  say(`On the ledger the administrator is refused an exit, an erasure attestation and Alice's asset list: ${JSON.stringify(adminLedger)}`);
  const serviceAddr = deployment.serviceAddress as string;
  const SERVICE_ROLE = ethers.id("SERVICE_ROLE");
  const roles = {
    administratorHoldsServiceRole: await adminReg.hasRole(SERVICE_ROLE, admin.address),
    keyServiceHoldsServiceRole: await adminReg.hasRole(SERVICE_ROLE, serviceAddr),
    keyServiceHoldsAdminRole: await adminReg.hasRole(ethers.id("ADMIN_ROLE"), serviceAddr),
  };
  say(`Roles: ${JSON.stringify(roles)}`);
  facts.administrator = { l2: adminRead, ledger: adminLedger, roles };
  facts.assetId = assetId;
  facts.assetTxIdAlice = assetTx0;
  facts.aliceReadStatus = mine.status;
  facts.carolReadBeforeTransfer = carolTry.status;

  // 3. Visibility ------------------------------------------------------------------------------
  step("3. Alice hides the record of her own ownership");
  printHistory("Carol sees:", await historyAs(carol, assetId));
  await mined("Alice", `setRecordHidden(${assetId}, 0, true)`, aliceReg.setRecordHidden(assetId, 0, true));
  const hiddenView = await historyAs(carol, assetId);
  printHistory("Carol sees after Alice hides the record:", hiddenView);
  const ownView = await historyAs(alice, assetId);
  printHistory("Alice still sees:", ownView);
  facts.visibilityCarolHidden = hiddenView;
  await mined("Alice", `setRecordHidden(${assetId}, 0, false)`, aliceReg.setRecordHidden(assetId, 0, false));

  // 4. Recovery nonce exported before anything is erased --------------------------------------
  step("4. Alice keeps a recovery nonce for her personal data");
  const exportRes = (await (await post(A, "/recovery/export", { txIds: [aliceRegTx] })).json()) as any;
  const nonce: string = exportRes.exports[0].nonce;
  const early = await post(A, "/recovery/retrieve", { txId: aliceRegTx, nonce, dataType: "USER_PII" });
  say(`Recovery while the key is still live: HTTP ${early.status} (the data can be read normally)`);
  facts.recoveryWhileLive = early.status;

  // 5. Transfer and key rotation ---------------------------------------------------------------
  step("5. Alice sells the asset to Bob; the key service re-keys the data to Bob");
  const sold = await mined("Alice", `transferAsset(${assetId}, Bob)`, aliceReg.transferAsset(assetId, bob.address));
  const assetTx1 = eventArg(aliceReg, sold, "AssetTransferred", "transactionId").toString();
  const bobRead = await readUntil200(B, assetTx1, "ASSET_METADATA");
  say(`Bob reads the data under his own transaction ${assetTx1}: HTTP ${bobRead.status}, name "${bobRead.body?.data?.name}"`);
  const aliceOld = await read(A, assetTx0, "ASSET_METADATA");
  say(`Alice asks for the data under her old transaction ${assetTx0}: HTTP ${aliceOld.status}`);
  facts.assetTxIdBob = assetTx1;
  facts.bobReadStatus = bobRead.status;
  facts.aliceReadAfterTransfer = aliceOld.status;
  printHistory("Carol sees the two records:", await historyAs(carol, assetId));
  await mined("Bob", `setRecordHidden(${assetId}, 1, true)`, bobReg.setRecordHidden(assetId, 1, true));
  printHistory("Carol sees after Bob hides his record:", await historyAs(carol, assetId));
  const bobOwnView = await historyAs(bob, assetId);
  printHistory("Bob still sees:", bobOwnView);
  facts.visibilityBobOwnView = bobOwnView;
  await mined("Bob", `setRecordHidden(${assetId}, 1, false)`, bobReg.setRecordHidden(assetId, 1, false));

  // 6. Exit: sign, schedule, cancel, sign again, wait for the window --------------------------
  step("6. Alice signs an exit, cancels it, then signs again and lets it run");
  const first = await signExit(alice);
  const firstRes = await post({ "Content-Type": "application/json" }, "/exit", { user: alice.address, deadline: String(first.deadline), signature: first.signature });
  const firstHash = ((await firstRes.json()) as any).txHash as string;
  const firstReceipt = (await provider.waitForTransaction(firstHash))!;
  const firstBlock = firstReceipt.blockNumber, firstTs = await blockTime(firstBlock);
  trace.push({ step: currentStep, actor: "Key service", call: "exitUser(Alice) [first request]", block: firstBlock, timestamp: firstTs, gasUsed: firstReceipt.gasUsed.toString(), hash: firstHash });
  say(`first request included in block ${firstBlock} at t=${firstTs}`);
  const pending = await adminReg.pendingExit(alice.address);
  say(`pendingExit(Alice) -> due ${pending[0]}  (${Number(pending[0]) - firstTs} s after the block)`);
  printHistory("Carol sees while the exit is pending:", await historyAs(carol, assetId));
  await mined("Alice", "cancelExit()", aliceReg.cancelExit());
  say(`cancellations counted for Alice: ${await adminReg.exitCancellations(alice.address)}`);
  const stale = await post({ "Content-Type": "application/json" }, "/exit", { user: alice.address, deadline: String(first.deadline), signature: first.signature });
  say(`The first signature, sent again after the cancel: HTTP ${stale.status}`);
  facts.staleSignatureStatus = stale.status;

  const second = await signExit(alice);
  const secondRes = await post({ "Content-Type": "application/json" }, "/exit", { user: alice.address, deadline: String(second.deadline), signature: second.signature });
  const secondHash = ((await secondRes.json()) as any).txHash as string;
  const secondReceipt = (await provider.waitForTransaction(secondHash))!;
  const N = secondReceipt.blockNumber, T = await blockTime(N);
  trace.push({ step: currentStep, actor: "Key service", call: "exitUser(Alice) [second request]", block: N, timestamp: T, gasUsed: secondReceipt.gasUsed.toString(), hash: secondHash });
  const due = Number((await adminReg.pendingExit(alice.address))[0]);
  say(`second request included in block N=${N} at T=${T}, window ${due - T} s, due at ${due}`);

  const completedFilter = adminReg.filters.UserExitCompleted(alice.address);
  let M = 0;
  for (let i = 0; i < 600 && M === 0; i++) {
    const ev = await adminReg.queryFilter(completedFilter, N);
    if (ev.length) M = ev[0].blockNumber;
    else await sleep(250);
  }
  if (!M) throw new Error("exit was not finalised in time");
  const Mt = await blockTime(M);
  const passed: { block: number; timestamp: number; transactions: number }[] = [];
  for (let b = N; b <= M; b++) {
    const blk = (await provider.getBlock(b))!;
    passed.push({ block: b, timestamp: Number(blk.timestamp), transactions: blk.transactions.length });
  }
  for (const p of passed) say(`block ${p.block}  t=${p.timestamp}  ${p.transactions} transaction(s)${p.block === N ? "  <- exit scheduled" : p.block === M ? "  <- finalizeExit" : ""}`);
  const firstAtOrAfterDue = passed.find(p => p.timestamp >= due)!.block;
  say(`first block at or after the due time: ${firstAtOrAfterDue}. The call to finalizeExit was mined in block M=${M} at t=${Mt}`);
  const finalizeBlock = (await provider.getBlock(M, true))!;
  const finalizeTx = finalizeBlock.prefetchedTransactions.find(t => t.to?.toLowerCase() === deployment.contracts.AssetRegistry.address.toLowerCase())!;
  const finalizeReceipt = (await provider.getTransactionReceipt(finalizeTx.hash))!;
  trace.push({ step: currentStep, actor: "Key service", call: "finalizeExit(Alice)", block: M, timestamp: Mt, gasUsed: finalizeReceipt.gasUsed.toString(), hash: finalizeTx.hash });
  facts.exit = { firstRequestBlock: firstBlock, N, T, window: due - T, due, firstAtOrAfterDue, M, Mt, blocksBetween: M - N, passed };

  // 7. After the exit -----------------------------------------------------------------------------
  step("7. After the exit");
  let proof = ethers.ZeroHash;
  for (let i = 0; i < 300 && proof === ethers.ZeroHash; i++) { proof = await adminReg.getErasureProof(alice.address); if (proof === ethers.ZeroHash) await sleep(200); }
  const proofEvents = await adminReg.queryFilter(adminReg.filters.ErasureProofRecorded(alice.address), M);
  const proofBlock = proofEvents[0].blockNumber;
  say(`Erasure attestation on the ledger, block ${proofBlock} at t=${await blockTime(proofBlock)}: ${proof}`);
  facts.proofBlock = proofBlock;
  const piiAfter = await read(A, aliceRegTx, "USER_PII");
  say(`Alice reads her personal data the normal way: HTTP ${piiAfter.status}`);
  const bobAfter = await read(B, assetTx1, "ASSET_METADATA");
  say(`Bob reads the asset data: HTTP ${bobAfter.status}, name "${bobAfter.body?.data?.name}"`);
  const recovered = await post(A, "/recovery/retrieve", { txId: aliceRegTx, nonce, dataType: "USER_PII" });
  const recoveredBody = (await recovered.json()) as any;
  say(`Alice recovers her data with the nonce she kept: HTTP ${recovered.status}, name "${recoveredBody?.data?.name}"`);
  const wrong = await post(A, "/recovery/retrieve", { txId: aliceRegTx, nonce: "00".repeat(32), dataType: "USER_PII" });
  say(`A wrong nonce: HTTP ${wrong.status}`);
  const soldRecover = await post(A, "/recovery/retrieve", { txId: assetTx0, nonce, dataType: "ASSET_METADATA" });
  say(`Recovery of the asset Alice no longer owns: HTTP ${soldRecover.status}`);
  facts.afterExit = {
    proof, aliceNormalReadStatus: piiAfter.status, bobReadStatus: bobAfter.status,
    recoveryStatus: recovered.status, wrongNonceStatus: wrong.status, soldAssetRecoveryStatus: soldRecover.status,
  };

  // 8. Provenance ---------------------------------------------------------------------------------
  step("8. The history of the asset after Alice has left");
  const carolAfter = await historyAs(carol, assetId);
  const bobAfterView = await historyAs(bob, assetId);
  const adminView = await historyAs(admin, assetId);
  const aliceView = await historyAs(alice, assetId);
  printHistory("Carol sees (the departed account is private):", carolAfter);
  printHistory("Alice sees (she is a party to both records):", aliceView);
  printHistory("Bob sees (he is a party to record 1 only):", bobAfterView);
  printHistory("The administrator sees (as any third party):", adminView);
  facts.provenance = { carol: carolAfter, bob: bobAfterView, alice: aliceView, admin: adminView };

  const out = path.resolve(__dirname, "..", "benchmark", "results", "scenario.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ date: new Date().toISOString(), facts, trace }, null, 2));
  say(`\nWrote ${path.relative(process.cwd(), out)}`);
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
