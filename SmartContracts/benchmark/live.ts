/**
 * Live-stack latency and throughput benchmark (L1 + L2 + L3).
 *
 * Needs the stack running on a fresh chain, without the Frontend:
 *   CI=1 scripts/dev-up.sh --no-seed --no-frontend      (from the repo root)
 *   npm run bench:live                                   (from SmartContracts)
 *
 * Env: BENCH_LABEL (default "current"), BENCH_ONLY (substring of a scenario name),
 *      BENCH_REPS (repetitions of the single-operation scenarios, default 20).
 *
 * Every measurement is a wall-clock interval on one machine. L1 is the hardhat node, which
 * mines every transaction at once and adds an empty block each second so that chain time
 * advances. Block time and finality are therefore NOT included: on a public chain add them
 * to every interval that starts at a transaction submission. Run it on this default stack,
 * because the exit scheduler of L2 needs the empty blocks to find a scheduled exit due.
 */
import { ethers } from "ethers";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execSync } from "child_process";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const L2 = process.env.L2_URL ?? "http://127.0.0.1:3001";
const L3_INTERNAL_KEY = process.env.L3_INTERNAL_KEY ?? "dev-only-l2-l3-shared-secret-change-in-production";
const REPS = parseInt(process.env.BENCH_REPS ?? "20", 10);
const MNEMONIC = "test test test test test test test test test test test junk";
const POLL_MS = 5;

const deployment = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "..", "..", "shared", "deployments", "localhost.json"), "utf8"),
);
const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 });
provider.pollingInterval = 10;

const wallet = (i: number) =>
  ethers.HDNodeWallet.fromMnemonic(ethers.Mnemonic.fromPhrase(MNEMONIC), `m/44'/60'/0'/0/${i}`).connect(provider);
// Account 0 is the deployer. The harness uses its own administrator and its own service account, so
// they never race with the accounts that the key service signs with.
const deployer = wallet(0);
const admin = wallet(19);
// Carries out exits in the harness. L2 signs with account 18, so the two never race on a nonce.
const service = wallet(17);
const registryFor = (w: ethers.Signer) => new ethers.Contract(deployment.contracts.AssetRegistry.address, deployment.contracts.AssetRegistry.abi, w);
const adminRegistry = registryFor(admin);
const serviceRegistry = registryFor(service);

const now = () => performance.now();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

interface Stat { n: number; mean: number; p50: number; p95: number; min: number; max: number }
interface Row { scenario: string; metric: string; params: string; stat: Stat; note?: string }
const rows: Row[] = [];
const checks: { name: string; value: string | boolean | number }[] = [];

function stats(xs: number[]): Stat {
  const s = [...xs].sort((a, b) => a - b);
  const pct = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  return { n: s.length, mean: xs.reduce((a, b) => a + b, 0) / xs.length, p50: pct(0.5), p95: pct(0.95), min: s[0], max: s[s.length - 1] };
}
const record = (scenario: string, metric: string, params: string, xs: number[], note?: string) =>
  rows.push({ scenario, metric, params, stat: stats(xs), note });

async function pollUntil(fn: () => Promise<boolean>, timeoutMs = 30000): Promise<number> {
  const t0 = now();
  while (now() - t0 < timeoutMs) {
    if (await fn()) return now() - t0;
    await sleep(POLL_MS);
  }
  throw new Error("timeout");
}

const keyAvailable = (txId: string) => async () =>
  (await fetch(`${L2}/keys/${txId}`, { headers: { "X-Internal-Key": L3_INTERNAL_KEY } })).status === 200;

async function mined(txPromise: Promise<any>): Promise<ethers.TransactionReceipt> {
  return (await (await txPromise).wait()) as ethers.TransactionReceipt;
}

function eventArg(reg: ethers.Contract, receipt: ethers.TransactionReceipt, name: string, arg: string): any {
  for (const log of receipt.logs) {
    const parsed = reg.interface.parseLog(log);
    if (parsed?.name === name) return parsed.args[arg];
  }
  throw new Error(`event ${name} not found`);
}

let nextWallet = 1; // wallets 17 to 19 are the harness service account, the key service and the harness admin, so users stop at 16 and continue from 20
interface User { w: ethers.HDNodeWallet; reg: ethers.Contract; headers: Record<string, string> }

async function login(w: ethers.HDNodeWallet): Promise<Record<string, string>> {
  const { message } = (await (await fetch(`${L2}/auth/nonce?address=${w.address}`)).json()) as { message: string };
  const sig = await w.signMessage(message);
  return { Authorization: `${w.address} ${sig}`, "Content-Type": "application/json" };
}

// Funds, registers and approves a fresh user. Returns key-derivation latency
// for the registration transaction (receipt -> Kr retrievable from L2).
async function newUser(): Promise<{ user: User; keyMs: number }> {
  const take = () => { if (nextWallet >= 17 && nextWallet <= 19) nextWallet = 20; return wallet(nextWallet++); };
  let w = take();
  while ((await adminRegistry.users(w.address)).isRegistered) w = take();
  await mined(admin.sendTransaction({ to: w.address, value: ethers.parseEther("5") }));
  const reg = registryFor(w);
  const t0 = now();
  const receipt = await mined(reg.registerUser());
  const txId = eventArg(reg, receipt, "UserRegistered", "transactionId").toString();
  await pollUntil(keyAvailable(txId));
  const keyMs = now() - t0;
  await mined(adminRegistry.approveUser(w.address));
  return { user: { w, reg, headers: await login(w) }, keyMs };
}

// Creates and approves an asset. Returns its ids and key-derivation latency.
async function newAsset(u: User): Promise<{ assetId: string; txId: string; keyMs: number }> {
  const t0 = now();
  const receipt = await mined(u.reg.createAsset("Bench asset"));
  const assetId = eventArg(u.reg, receipt, "AssetCreated", "assetId").toString();
  const txId = eventArg(u.reg, receipt, "AssetCreated", "transactionId").toString();
  await pollUntil(keyAvailable(txId));
  const keyMs = now() - t0;
  await mined(adminRegistry.approveAsset(assetId));
  return { assetId, txId, keyMs };
}

const payload = (bytes: number) => ({ description: "x".repeat(bytes), category: "Bench" });

async function store(u: User, txId: string, bytes: number): Promise<number> {
  const t0 = now();
  const r = await fetch(`${L2}/l3/store`, {
    method: "POST", headers: u.headers,
    body: JSON.stringify({ txId, dataType: "ASSET_METADATA", data: payload(bytes) }),
  });
  if (!r.ok) throw new Error(`store ${r.status}`);
  await r.arrayBuffer();
  return now() - t0;
}

async function retrieve(u: User, txId: string): Promise<{ ms: number; status: number }> {
  const t0 = now();
  const r = await fetch(`${L2}/l3/data/${txId}?dataType=ASSET_METADATA`, { headers: u.headers });
  await r.arrayBuffer();
  return { ms: now() - t0, status: r.status };
}

const kb = (n: number) => n * 1024;

// Signs and submits a free exit request through L2, as the Frontend does.
async function signedExit(u: User): Promise<void> {
  const { chainId } = await provider.getNetwork();
  const deadline = Number((await provider.getBlock("latest"))!.timestamp) + 3600;
  const signature = await u.w.signTypedData(
    { name: "PrivacyChain AssetRegistry", version: "1", chainId, verifyingContract: deployment.contracts.AssetRegistry.address },
    { ExitRequest: [{ name: "user", type: "address" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" }] },
    { user: u.w.address, deadline, nonce: await adminRegistry.exitCancellations(u.w.address) },
  );
  const r = await fetch(`${L2}/exit`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user: u.w.address, deadline: String(deadline), signature }),
  });
  if (!r.ok) throw new Error(`exit ${r.status}: ${await r.text()}`);
}
// L2 parses request bodies with express.json() at its 100 KB default, so 64 KB is the largest metadata payload that fits.
const SIZES = [kb(1), kb(16), kb(64)];

const scenarios: Record<string, () => Promise<void>> = {
  async keys() {
    const reg: number[] = [], ast: number[] = [];
    for (let i = 0; i < REPS; i++) {
      const { user, keyMs } = await newUser();
      reg.push(keyMs);
      ast.push((await newAsset(user)).keyMs);
    }
    record("keys", "submit registerUser -> L2 key usable", "", reg);
    record("keys", "submit createAsset -> L2 key usable", "", ast);
  },

  async storage() {
    const { user } = await newUser();
    const { txId } = await newAsset(user);
    for (const bytes of SIZES) {
      const st: number[] = [], rt: number[] = [];
      for (let i = 0; i < REPS; i++) st.push(await store(user, txId, bytes));
      for (let i = 0; i < REPS; i++) {
        const r = await retrieve(user, txId);
        if (r.status !== 200) throw new Error(`retrieve ${r.status}`);
        rt.push(r.ms);
      }
      record("storage", "store via L2 gateway (encrypt + pin)", `${bytes / 1024} KB`, st);
      record("storage", "retrieve via L2 gateway (fetch + decrypt)", `${bytes / 1024} KB`, rt);
    }
  },

  async images() {
    const { user } = await newUser();
    const { txId } = await newAsset(user);
    for (const bytes of [kb(256), kb(1024), kb(5 * 1024)]) {
      const up: number[] = [], down: number[] = [];
      const imageData = Buffer.alloc(bytes, 7).toString("base64");
      let cid = "";
      for (let i = 0; i < Math.min(REPS, 10); i++) {
        const t0 = now();
        const r = await fetch(`${L2}/l3/images`, {
          method: "POST", headers: user.headers,
          body: JSON.stringify({ txId, imageData, mimeType: "image/png" }),
        });
        if (!r.ok) throw new Error(`image upload ${r.status}`);
        cid = ((await r.json()) as { cid: string }).cid;
        up.push(now() - t0);
      }
      for (let i = 0; i < Math.min(REPS, 10); i++) {
        const t0 = now();
        const r = await fetch(`${L2}/l3/retrieve/${cid}?txId=${txId}`, { headers: user.headers });
        if (r.status !== 200) throw new Error(`image retrieve ${r.status}`);
        await r.arrayBuffer();
        down.push(now() - t0);
      }
      record("images", "upload via L2 gateway (base64 JSON, encrypt + pin)", `${bytes / 1024} KB image`, up);
      record("images", "retrieve via L2 gateway (fetch + decrypt)", `${bytes / 1024} KB image`, down);
    }
  },

  // From the transfer receipt to the new owner being able to read the asset.
  async transfer() {
    for (const bytes of [kb(1), kb(64)]) {
      const key: number[] = [], rekey: number[] = [];
      let oldOwnerStillReads = 0;
      const reps = Math.max(5, Math.floor(REPS / 2));
      for (let i = 0; i < reps; i++) {
        const { user: a } = await newUser();
        const { user: b } = await newUser();
        const asset = await newAsset(a);
        await store(a, asset.txId, bytes);
        const t0 = now();
        const receipt = await mined(a.reg.transferAsset(asset.assetId, b.w.address));
        const newTxId = eventArg(a.reg, receipt, "AssetTransferred", "transactionId").toString();
        await pollUntil(keyAvailable(newTxId));
        key.push(now() - t0);
        await pollUntil(async () => (await retrieve(b, newTxId)).status === 200);
        rekey.push(now() - t0);
        if ((await retrieve(a, asset.txId)).status === 200) oldOwnerStillReads++;
      }
      record("transfer", "submit transferAsset -> new owner's key usable", `${bytes / 1024} KB`, key);
      record("transfer", "submit transferAsset -> new owner can read asset (rekey done)", `${bytes / 1024} KB`, rekey);
      checks.push({ name: `previous owner can still read old transaction after transfer (${bytes / 1024} KB), runs out of ${reps}`, value: oldOwnerStillReads });
    }
  },

  // A user who exported a nonce before exiting can re-open that data afterwards. Nothing else can.
  async recovery() {
    const post = (u: User, route: string, body: unknown) =>
      fetch(`${L2}/recovery/${route}`, { method: "POST", headers: u.headers, body: JSON.stringify(body) });
    const recover = async (u: User, txId: string, nonce: string) => {
      const r = await post(u, "retrieve", { txId, nonce, dataType: "ASSET_METADATA" });
      return { status: r.status, body: (await r.json()) as any };
    };
    const { user } = await newUser();
    const kept = await newAsset(user);
    const dropped = await newAsset(user);
    await store(user, kept.txId, kb(1));
    await store(user, dropped.txId, kb(1));
    const exports = ((await (await post(user, "export", { txIds: [kept.txId] })).json()) as any).exports as { txId: string; nonce: string }[];
    const nonce = exports[0]?.nonce ?? "";
    const early = (await recover(user, kept.txId, nonce)).status;

    await signedExit(user);
    await pollUntil(async () => ((await (await fetch(`${L2}/status/${user.w.address.toLowerCase()}`)).json()) as any).erasureComplete === true, 60000);
    const normal = (await retrieve(user, kept.txId)).status;
    const t0 = now();
    const ok = await recover(user, kept.txId, nonce);
    const ms = now() - t0;
    const notExported = await recover(user, dropped.txId, nonce);
    const wrong = await recover(user, kept.txId, "00".repeat(32));

    const { user: other } = await newUser();
    const stranger = await recover(other, kept.txId, nonce);

    // The same holds after a transfer: the previous owner's exported nonce stops working.
    const { user: seller } = await newUser();
    const { user: buyer } = await newUser();
    const sold = await newAsset(seller);
    await store(seller, sold.txId, kb(1));
    const soldNonce = ((await (await post(seller, "export", { txIds: [sold.txId] })).json()) as any).exports[0].nonce as string;
    const receipt = await mined(seller.reg.transferAsset(sold.assetId, buyer.w.address));
    const newTxId = eventArg(seller.reg, receipt, "AssetTransferred", "transactionId").toString();
    await pollUntil(async () => (await retrieve(buyer, newTxId)).status === 200);
    await signedExit(seller);
    await pollUntil(async () => ((await (await fetch(`${L2}/status/${seller.w.address.toLowerCase()}`)).json()) as any).erasureComplete === true, 60000);
    const afterSale = await recover(seller, sold.txId, soldNonce);

    record("recovery", "recover request -> decrypted data after exit", "1 KB", [ms]);
    checks.push({ name: "recovery is refused while the key is still live", value: early === 409 });
    checks.push({ name: "normal retrieve returns 410 after exit", value: normal === 410 });
    checks.push({ name: "exported nonce recovers the data after exit", value: ok.status === 200 && ok.body?.data?.category === "Bench" });
    checks.push({ name: "an asset whose nonce was never exported cannot be recovered", value: notExported.status === 403 && notExported.body.reason === "NOT_EXPORTED" });
    checks.push({ name: "a wrong nonce does not decrypt", value: wrong.status === 403 });
    checks.push({ name: "another user cannot recover with the owner's nonce", value: stranger.status === 403 && stranger.body.reason === "NOT_OWNER" });
    checks.push({ name: "a previous owner's exported nonce is refused after a transfer", value: afterSale.status === 403 && afterSale.body.reason === "NOT_RECOVERABLE" });
  },

  // Exits along an ownership chain: only the exiting party's own key is destroyed, the chain stays intact and
  // the current owner keeps reading.
  async forgetting() {
    const exited = async (u: User) =>
      ((await (await fetch(`${L2}/status/${u.w.address.toLowerCase()}`)).json()) as any).erasureComplete === true;
    const leave = async (u: User) => {
      await signedExit(u);
      await pollUntil(() => exited(u), 60000);
    };
    const handOver = async (from: User, to: User, assetId: string) => {
      const receipt = await mined(from.reg.transferAsset(assetId, to.w.address));
      const txId = eventArg(from.reg, receipt, "AssetTransferred", "transactionId").toString();
      await pollUntil(async () => (await retrieve(to, txId)).status === 200);
      return txId;
    };
    // A departed holder's account is private, so a third party gets that holder's records blanked. Each record is
    // therefore read by one of its own parties, the holder named in the list at the same position.
    const chainOf = async (assetId: string, holders: User[]) => {
      const chain: any[] = [];
      for (let i = 0; i < holders.length; i++) chain.push((await holders[i].reg.getAssetHistory(assetId)).chain[i]);
      return chain;
    };
    const flags = async (assetId: string, holders: User[]) => (await chainOf(assetId, holders)).map((r: any) => r.keyDestroyed as boolean);
    const linked = async (assetId: string, holders: User[]) => {
      const chain = await chainOf(assetId, holders);
      return chain.every((r: any, i: number) => i === 0 || chain[i - 1].to === r.from);
    };

    // One hop: the seller leaves right after selling.
    const { user: p } = await newUser();
    const { user: q } = await newUser();
    const one = await newAsset(p);
    await store(p, one.txId, kb(1));
    const oneTx = await handOver(p, q, one.assetId);
    await leave(p);
    const oneHopRead = (await retrieve(q, oneTx)).status;
    const oneHopFlags = await flags(one.assetId, [p, q]);

    // Several hops: A -> B -> C -> D, then B leaves, then A, then D.
    const [a, b, c, d] = [(await newUser()).user, (await newUser()).user, (await newUser()).user, (await newUser()).user];
    const asset = await newAsset(a);
    await store(a, asset.txId, kb(1));
    await handOver(a, b, asset.assetId);
    await handOver(b, c, asset.assetId);
    const last = await handOver(c, d, asset.assetId);
    const before = await flags(asset.assetId, [a, b, c, d]);
    await leave(b);
    await leave(a);
    const afterMiddle = await flags(asset.assetId, [a, b, c, d]);
    const ownerStillReads = (await retrieve(d, last)).status;
    const intact = await linked(asset.assetId, [a, b, c, d]);
    await leave(d);
    const afterOwner = await flags(asset.assetId, [a, b, c, d, d]);
    const ownerErased = (await retrieve(d, last)).status;

    checks.push({ name: "one hop: the buyer keeps reading after the seller exits", value: oneHopRead === 200 });
    checks.push({ name: "one hop: the seller's exit does not mark the buyer's record as destroyed", value: oneHopFlags.length === 2 && oneHopFlags[1] === false });
    checks.push({ name: "several hops: no record is marked destroyed before any exit", value: before.length === 4 && before.every((f: boolean) => !f) });
    checks.push({ name: "several hops: exits of the first and a middle owner mark exactly their own records", value: JSON.stringify(afterMiddle) === JSON.stringify([true, true, false, false]) });
    checks.push({ name: "several hops: the current owner still reads, and the chain links are intact", value: ownerStillReads === 200 && intact });
    checks.push({ name: "several hops: the current owner's own exit erases their data, marks their record and appends the burn as the last record", value: ownerErased === 410 && JSON.stringify(afterOwner) === JSON.stringify([true, true, false, true, true]) });
  },

  // What the administrator and the key service's own account can and cannot do. The administrator holds a role and no key.
  async roles() {
    const { user: owner } = await newUser();
    const { user: buyer } = await newUser();
    const asset = await newAsset(owner);
    const stored = await fetch(`${L2}/l3/store`, {
      method: "POST", headers: owner.headers,
      body: JSON.stringify({ txId: asset.txId, dataType: "ASSET_METADATA", data: payload(kb(1)) }),
    });
    const cid = ((await stored.json()) as { cid: string }).cid;
    const adminHeaders = await login(admin);
    const status = async (route: string) => (await fetch(`${L2}${route}`, { headers: adminHeaders })).status;
    checks.push({ name: "roles: the administrator cannot read an owner's data through the key service", value: (await status(`/l3/retrieve/${cid}?txId=${asset.txId}`)) === 403 && (await status(`/l3/data/${asset.txId}?dataType=ASSET_METADATA`)) === 403 });
    checks.push({ name: "roles: the administrator gets no detail of a private asset and no list of assets", value: (await status(`/assets/${asset.assetId}`)) === 403 && (await status("/assets")) === 404 });
    const refused = async (call: Promise<unknown>) => { try { await call; return false; } catch { return true; } };
    checks.push({ name: "roles: the administrator cannot read another user's asset list", value: await refused(adminRegistry.getUserAssets.staticCall(owner.w.address)) });
    await mined(owner.reg.setRecordHidden(asset.assetId, 0, true));
    const adminRecord = (await adminRegistry.getAssetHistory(asset.assetId)).chain[0];
    const ownerRecord = (await owner.reg.getAssetHistory(asset.assetId)).chain[0];
    checks.push({ name: "roles: a hidden record is blanked for the administrator and full for its party", value: adminRecord.to === ethers.ZeroAddress && adminRecord.hidden && ownerRecord.to === owner.w.address });
    await mined(owner.reg.setVisibility(true, false));
    checks.push({ name: "roles: the administrator gets no transaction list of an account that made its transactions private", value: (await adminRegistry.getUserTransactions(owner.w.address)).length === 0 });
    await mined(owner.reg.setVisibility(true, true));
    checks.push({ name: "roles: the administrator has no exit function and the attestation is not its to record", value: (await refused(adminRegistry.exitUser.staticCall(owner.w.address, 0, "0x"))) && (await refused(adminRegistry.recordErasureProof.staticCall(owner.w.address, ethers.keccak256("0x01"), 1))) });
    checks.push({ name: "roles: the service account cannot approve, reject or set a policy", value: (await refused(serviceRegistry.approveUser.staticCall(buyer.w.address))) && (await refused(serviceRegistry.rejectAsset.staticCall(asset.assetId))) && (await refused(serviceRegistry.setExitPolicy.staticCall(0, 3))) });
    await mined(owner.reg.setAssetVisibility(asset.assetId, true));
    const sold = await mined(owner.reg.transferAsset(asset.assetId, buyer.w.address));
    checks.push({ name: "roles: the explorer flag of an asset returns to private when it is transferred", value: (await adminRegistry.getAssetDetail(asset.assetId)).isPublic === false && !!sold });
    // A valuation put up for review is readable to the administrator while it is pending and no longer after the decision.
    const buyerAsset = await newAsset(buyer);
    const requested = await mined(buyer.reg.requestFinancialAssertion(buyerAsset.assetId, ethers.ZeroAddress));
    const assertionTx = eventArg(buyer.reg, requested, "FinancialAssertionRequested", "transactionId").toString();
    await pollUntil(keyAvailable(assertionTx));
    const put = await fetch(`${L2}/l3/store`, {
      method: "POST", headers: buyer.headers,
      body: JSON.stringify({ txId: assertionTx, dataType: "VALUATION", data: { value: 100, currencyCode: "USD", entity: "Bench" } }),
    });
    const queue = async (headers: Record<string, string>) => ((await (await fetch(`${L2}/assertions`, { headers })).json()) as any).assertions as any[];
    await pollUntil(async () => (await queue(adminHeaders)).some(r => r.txId === assertionTx));
    const pending = (await queue(adminHeaders)).find(r => r.txId === assertionTx);
    await mined(adminRegistry.decideFinancialAssertion(assertionTx, true));
    await pollUntil(async () => !(await queue(adminHeaders)).some(r => r.txId === assertionTx));
    const owners = (await queue(buyer.headers)).find(r => r.txId === assertionTx);
    checks.push({ name: "roles: a valuation under review is readable to the administrator, and after the decision only to its submitter", value: put.ok && pending?.data?.value === 100 && owners?.data?.value === 100 });
  },

  // After a BUSINESS upgrade L2 must stop serving a user's data until that user approves. Moves chain time by the gate's delay.
  async upgradeGate() {
    const info = deployment.contracts.UpgradeGate;
    const gate = new ethers.Contract(info.address, info.abi, admin);
    const { user } = await newUser();
    const asset = await newAsset(user);
    await store(user, asset.txId, kb(1));
    const before = (await retrieve(user, asset.txId)).status;
    const artifact = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "artifacts", "contracts", "AssetRegistry.sol", "AssetRegistry.json"), "utf8"));
    const impl = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, admin).deploy();
    await impl.waitForDeployment();
    const id = (await gate.proposalCount()) + 1n;
    await mined(gate.propose(await impl.getAddress(), "0x", 1));
    await provider.send("evm_increaseTime", [Number(await gate.minDelay()) + 1]);
    await provider.send("evm_mine", []);
    await mined(gate.execute(id, "0x"));
    await sleep(3100);
    const locked = (await retrieve(user, asset.txId)).status;
    const t0 = now();
    await mined(new ethers.Contract(info.address, info.abi, user.w).approve());
    await pollUntil(async () => (await retrieve(user, asset.txId)).status === 200);
    record("upgrade gate", "approval until data is served again", "1 user", [now() - t0]);
    checks.push({ name: "data is served before a BUSINESS upgrade", value: before === 200 });
    checks.push({ name: "L2 answers 423 for an unapproved user after a BUSINESS upgrade", value: locked === 423 });
    checks.push({ name: "data is served again after the user approves", value: (await retrieve(user, asset.txId)).status === 200 });
  },

  // From the exit request receipt to the on-chain attestation and to every key destroyed.
  // The window is set to zero here so the figures measure the exit itself, see exitWindow for the wait.
  async exit() {
    await mined(adminRegistry.setExitPolicy(0, 3));
    const matrix: [number, number, string][] = [
      [2, 1, "signed"], [2, 5, "signed"], [2, 10, "signed"], [2, 25, "signed"],
      [0, 1, "signed"], [0, 5, "signed"], [0, 10, "signed"],
      [2, 5, "self-service"],
      [2, 5, "inactivity"],
    ];
    const names: Record<number, string> = { 0: "TRANSFER_TO_SYSTEM", 2: "BURN" };
    {
      const { user: active } = await newUser();
      let refused = false;
      try { await serviceRegistry.exitUser.staticCall(active.w.address, 0, "0x"); } catch { refused = true; }
      checks.push({ name: "platform cannot exit an active user without a signature", value: refused });
    }
    for (const [policy, n, mode] of matrix) {
      const proof: number[] = [], destroyed: number[] = [];
      let erasedOk = 0;
      const reps = 3;
      for (let r = 0; r < reps; r++) {
        const { user } = await newUser();
        await mined(user.reg.setInactivePolicy(policy, ethers.ZeroAddress));
        const txIds: string[] = [];
        for (let i = 0; i < n; i++) {
          const a = await newAsset(user);
          await store(user, a.txId, kb(1));
          txIds.push(a.txId);
        }
        if (mode === "inactivity") {
          // Moves chain time forward for everything after it, so this mode stays last.
          await provider.send("evm_increaseTime", [366 * 24 * 3600]);
          await provider.send("evm_mine", []);
        }
        const t0 = now();
        if (mode === "self-service") await mined(user.reg.requestExit());
        else if (mode === "inactivity") await mined(serviceRegistry.exitUser(user.w.address, 0, "0x"));
        else await signedExit(user);
        await pollUntil(async () => (await adminRegistry.getErasureProof(user.w.address)) !== ethers.ZeroHash, 60000);
        proof.push(now() - t0);
        await pollUntil(async () => ((await (await fetch(`${L2}/status/${user.w.address.toLowerCase()}`)).json()) as any).erasureComplete === true, 60000);
        destroyed.push(now() - t0);
        // Policy BURN erases the data; a transfer disposition re-keys it to the system, so only the user's own keys are gone.
        if (policy === 2 && (await retrieve(user, txIds[0])).status === 410) erasedOk++;
      }
      record("exit", "submit exit -> erasure attestation on L1", `${names[policy]}, ${n} assets, ${mode}`, proof);
      record("exit", "submit exit -> all of the user's keys destroyed", `${names[policy]}, ${n} assets, ${mode}`, destroyed);
      if (policy === 2) checks.push({ name: `retrieve returns 410 after BURN exit (${n} assets, ${mode}), runs out of ${reps}`, value: erasedOk });
    }
  },

  async throughput() {
    const { user } = await newUser();
    const { txId } = await newAsset(user);
    await store(user, txId, kb(1));
    for (const c of [1, 4, 16]) {
      for (const op of ["retrieve", "store"] as const) {
        const total = op === "retrieve" ? 200 : 100;
        const lat: number[] = [];
        let errors = 0;
        let issued = 0;
        const t0 = now();
        await Promise.all(Array.from({ length: c }, async () => {
          while (issued < total) {
            issued++;
            try {
              if (op === "retrieve") { const r = await retrieve(user, txId); if (r.status !== 200) errors++; lat.push(r.ms); }
              else lat.push(await store(user, txId, kb(1)));
            } catch { errors++; }
          }
        }));
        const secs = (now() - t0) / 1000;
        record("throughput", `${op} latency under load`, `concurrency ${c}, 1 KB`, lat, `${(lat.length / secs).toFixed(1)} ops/s, ${errors} errors`);
      }
    }
  },

  // A requested exit waits out its window with the assets and keys intact, and a cancel stops it.
  async exitWindow() {
    const WINDOW = 6;
    await mined(adminRegistry.setExitPolicy(WINDOW, 3));
    const hasProof = async (u: User) => (await adminRegistry.getErasureProof(u.w.address)) !== ethers.ZeroHash;
    const { user: leaver } = await newUser();
    const a = await newAsset(leaver);
    await store(leaver, a.txId, kb(1));
    const t0 = now();
    await signedExit(leaver);
    const [due] = await adminRegistry.pendingExit(leaver.w.address);
    const duringWindow = (await retrieve(leaver, a.txId)).status === 200;
    let frozen = false;
    try { await leaver.reg.createAsset.staticCall("During window"); } catch { frozen = true; }
    await pollUntil(async () => await hasProof(leaver), 60000);
    const total = now() - t0;
    const dueAt = Number(due);
    record("exit window", "request -> erasure attestation on L1", `${WINDOW} s window, 1 asset`, [total],
      `window of ${WINDOW} s on chain time, which has whole-second resolution`);
    const afterWindow = (await retrieve(leaver, a.txId)).status === 410;

    const { user: changer } = await newUser();
    const b = await newAsset(changer);
    await store(changer, b.txId, kb(1));
    await mined(changer.reg.setVisibility(true, true));
    await signedExit(changer);
    const { user: observer } = await newUser();
    const hiddenFromOthers = async () => (await observer.reg.getAssetHistory.staticCall(b.assetId)).chain.some((r: any) => r.hidden);
    const hiddenWhilePending = await hiddenFromOthers();
    await mined(changer.reg.cancelExit());
    const shownAgain = !(await hiddenFromOthers());
    await sleep((WINDOW + 4) * 1000);
    const kept = (await retrieve(changer, b.txId)).status === 200;
    const count = await adminRegistry.exitCancellations(changer.w.address);
    const stillActive = (await adminRegistry.users(changer.w.address)).isActive;
    await mined(adminRegistry.setExitPolicy(0, 3));

    checks.push({ name: "data stays readable while the exit waits out its window", value: duringWindow && dueAt > 0 });
    checks.push({ name: "an account with a pending exit is frozen", value: frozen });
    checks.push({ name: "other users no longer see the account's records while the exit is pending, and see them again after a cancel", value: hiddenWhilePending && shownAgain });
    checks.push({ name: "L2 finalises the exit and the data returns 410 afterwards", value: afterWindow });
    checks.push({ name: "a cancelled exit never runs: data readable, account active, cancellation counted", value: kept && stillActive && count === 1n });
  },

  // An upgrade that skips the gate must lock everyone, because L2 compares the proxy's real implementation with the gate's record.
  // Leaves the registry permissive, so it has to run last.
  async upgradeBypass() {
    const info = deployment.contracts.UpgradeGate;
    const gate = new ethers.Contract(info.address, info.abi, admin);
    const { user } = await newUser();
    const asset = await newAsset(user);
    await store(user, asset.txId, kb(1));
    const served = (await retrieve(user, asset.txId)).status === 200;
    const deploy = async (name: string) => {
      const a = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "artifacts", "contracts", name.startsWith("Mock") ? `mocks/${name}.sol` : `${name}.sol`, `${name}.json`), "utf8"));
      const c = await new ethers.ContractFactory(a.abi, a.bytecode, admin).deploy();
      await c.waitForDeployment();
      return c.getAddress();
    };
    const permissive = await deploy("MockPermissiveRegistry");
    const id = (await gate.proposalCount()) + 1n;
    await mined(gate.propose(permissive, "0x", 0));
    await provider.send("evm_increaseTime", [Number(await gate.minDelay()) + 1]);
    await provider.send("evm_mine", []);
    await mined(gate.execute(id, "0x"));
    await sleep(3100);
    const afterGated = (await retrieve(user, asset.txId)).status === 200;
    await mined(adminRegistry.upgradeToAndCall(await deploy("AssetRegistry"), "0x"));
    await sleep(3100);
    const r = await fetch(`${L2}/l3/data/${asset.txId}?dataType=ASSET_METADATA`, { headers: user.headers });
    const body: any = await r.json();
    checks.push({ name: "a gated maintenance upgrade does not interrupt service", value: served && afterGated });
    checks.push({ name: "L2 answers 423 UPGRADE_NOT_VIA_GATE after an upgrade that bypassed the gate", value: r.status === 423 && body.code === "UPGRADE_NOT_VIA_GATE" });
  },
};

function toMarkdown(env: any): string {
  const out = [`# Live-stack benchmark: ${env.label}`, "", "```json", JSON.stringify(env, null, 2), "```", ""];
  for (const sc of [...new Set(rows.map(r => r.scenario))]) {
    out.push(`## ${sc}`, "", "| Metric | Parameters | n | mean ms | p50 ms | p95 ms | min ms | max ms | Note |", "|---|---|---:|---:|---:|---:|---:|---:|---|");
    for (const r of rows.filter(x => x.scenario === sc)) {
      const s = r.stat, f = (v: number) => v.toFixed(1);
      out.push(`| ${r.metric} | ${r.params} | ${s.n} | ${f(s.mean)} | ${f(s.p50)} | ${f(s.p95)} | ${f(s.min)} | ${f(s.max)} | ${r.note ?? ""} |`);
    }
    out.push("");
  }
  out.push("## Checks", "", ...checks.map(c => `- ${c.name}: ${c.value}`), "");
  return out.join("\n");
}

async function main() {
  const label = process.env.BENCH_LABEL ?? "current";
  const only = process.env.BENCH_ONLY;
  try { await fetch(`${L2}/health`); } catch { throw new Error(`L2 not reachable at ${L2}. Start the stack first.`); }
  const errors: string[] = [];
  const ADMIN_ROLE = ethers.id("ADMIN_ROLE");
  if (!(await adminRegistry.hasRole(ADMIN_ROLE, admin.address))) {
    await mined(registryFor(deployer).grantRole(ADMIN_ROLE, admin.address));
  }
  const SERVICE_ROLE = ethers.id("SERVICE_ROLE");
  if (!(await adminRegistry.hasRole(SERVICE_ROLE, service.address))) {
    await mined(registryFor(deployer).grantRole(SERVICE_ROLE, service.address));
  }
  for (const [name, fn] of Object.entries(scenarios)) {
    if (only && !name.includes(only)) continue;
    console.log(`> ${name}`);
    const t0 = now();
    try { await fn(); } catch (e: any) { errors.push(`${name}: ${e.message}`); console.error(`  failed: ${e.message}`); }
    console.log(`  ${((now() - t0) / 1000).toFixed(1)} s`);
  }
  const git = (c: string) => { try { return execSync(c, { cwd: __dirname }).toString().trim(); } catch { return "unknown"; } };
  const env = {
    label,
    date: new Date().toISOString(),
    commit: git("git rev-parse --short HEAD"),
    dirty: git("git status --porcelain -- ..").length > 0,
    machine: `${os.cpus()[0].model}, ${os.cpus().length} cores, ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB`,
    node: process.version,
    l1: "hardhat node, each transaction mined at once, empty block every second",
    reps: REPS,
    pollIntervalMs: POLL_MS,
    errors,
  };
  const dir = path.join(__dirname, "results");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `live-${label}.json`), JSON.stringify({ env, rows, checks }, null, 2));
  fs.writeFileSync(path.join(dir, `live-${label}.md`), toMarkdown(env));
  console.log(`Wrote benchmark/results/live-${label}.{json,md}`);
  process.exit(errors.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
