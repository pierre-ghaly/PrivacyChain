import { ethers, upgrades, network, artifacts } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Initial deployment script for the AssetRegistry UUPS proxy.
 *
 * Deploys the proxy + implementation, calls initialize(), and writes a
 * deployment artifact to ../shared/deployments/<network>.json so the
 * frontend can import the ABI and address directly (single source of truth,
 * no ABI drift).
 *
 * Environment variables:
 *   SERVICE_ADDRESS (optional on a local node) — the account of the key service, which
 *                   receives the service role. Defaults to Hardhat account 18.
 *   SYSTEM_ADDRESS  (optional) — overrides the canonical system address.
 *                   Defaults to the deployer if not set.
 *   UPGRADE_DELAY_SECONDS (optional) — minimum time between announcing and
 *                   executing an upgrade. Defaults to 2 days.
 *   EXIT_WINDOW_SECONDS (optional) — how long a
 *                   scheduled exit, requested or by inactivity, waits before it
 *                   can be finalized (cap 30 days). Default 30 days.
 *   FREE_CANCELLATIONS (optional) — cancellations after which the platform
 *                   stops paying to schedule a signed exit. Defaults to 3.
 *
 * Usage:
 *   npx hardhat run scripts/deploy.ts --network <network>
 */
async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Network:           ", network.name);
  console.log("Deploying as:      ", deployer.address);

  const systemAddress = process.env.SYSTEM_ADDRESS ?? deployer.address;
  console.log("System address:    ", systemAddress);

  const AssetRegistry = await ethers.getContractFactory("AssetRegistry");

  const assetRegistry = await upgrades.deployProxy(
    AssetRegistry,
    [deployer.address, systemAddress],
    { initializer: "initialize", kind: "uups" }
  );

  await assetRegistry.waitForDeployment();

  const proxyAddress = await assetRegistry.getAddress();
  console.log("AssetRegistry Proxy:", proxyAddress);

  // The key service signs with its own account, which carries the service role and no governance power.
  // On a local node that is Hardhat account 18. Elsewhere SERVICE_ADDRESS must be given.
  const localService = (await ethers.getSigners())[18]?.address;
  const serviceAddress = process.env.SERVICE_ADDRESS ?? localService;
  if (!serviceAddress) throw new Error("SERVICE_ADDRESS is required on this network");
  await (await assetRegistry.grantRole(await assetRegistry.SERVICE_ROLE(), serviceAddress)).wait();
  console.log("Service account:   ", serviceAddress);

  // From here on only the gate can upgrade the proxy, after a public announcement and a delay.
  const upgradeDelay = Number(process.env.UPGRADE_DELAY_SECONDS ?? 2 * 24 * 3600);
  const Gate = await ethers.getContractFactory("UpgradeGate");
  const currentImpl = await upgrades.erc1967.getImplementationAddress(proxyAddress);
  const gate = await Gate.deploy(proxyAddress, upgradeDelay, currentImpl);
  await gate.waitForDeployment();
  await (await assetRegistry.setUpgradeGate(await gate.getAddress())).wait();
  console.log("UpgradeGate:       ", await gate.getAddress(), `(delay ${upgradeDelay}s)`);

  const day = 24 * 3600;
  const exitWindow = Number(process.env.EXIT_WINDOW_SECONDS ?? 30 * day);
  const freeCancellations = Number(process.env.FREE_CANCELLATIONS ?? 3);
  await (await assetRegistry.setExitPolicy(exitWindow, freeCancellations)).wait();
  console.log("Exit window:       ", `${exitWindow}s, ${freeCancellations} free cancellations`);

  // Stateless admin reads kept out of the registry for contract size, safe to redeploy.
  const Views = await ethers.getContractFactory("RegistryViews");
  const views = await Views.deploy(proxyAddress);
  await views.waitForDeployment();
  console.log("RegistryViews:     ", await views.getAddress());

  // Export deployment artifact to the shared folder so the frontend can consume it.
  const artifact = await artifacts.readArtifact("AssetRegistry");
  const gateArtifact = await artifacts.readArtifact("UpgradeGate");
  const viewsArtifact = await artifacts.readArtifact("RegistryViews");
  const chainId = Number((await ethers.provider.getNetwork()).chainId);

  const deployment = {
    network: network.name,
    chainId,
    deployer: deployer.address,
    systemAddress,
    serviceAddress,
    deployedAt: new Date().toISOString(),
    contracts: {
      AssetRegistry: {
        address: proxyAddress,
        abi: artifact.abi,
      },
      UpgradeGate: {
        address: await gate.getAddress(),
        abi: gateArtifact.abi,
      },
      RegistryViews: {
        address: await views.getAddress(),
        abi: viewsArtifact.abi,
      },
    },
  };

  const sharedDir = path.resolve(__dirname, "..", "..", "shared", "deployments");
  fs.mkdirSync(sharedDir, { recursive: true });
  const outFile = path.join(sharedDir, `${network.name}.json`);
  fs.writeFileSync(outFile, JSON.stringify(deployment, null, 2));
  console.log("Deployment written: ", outFile);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
