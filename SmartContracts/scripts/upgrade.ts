import { ethers, upgrades } from "hardhat";

/**
 * Upgrade script for the AssetRegistry UUPS proxy.
 *
 * Once the proxy is wired to an UpgradeGate (deploy.ts does this), only the
 * gate can upgrade it, in two steps separated by the gate's minimum delay.
 *
 *   Step 1, announce:
 *     PROXY_ADDRESS=0x... GATE_ADDRESS=0x... CATEGORY=BUSINESS|MAINTENANCE \
 *       npx hardhat run scripts/upgrade.ts --network <network>
 *     Deploys the new implementation (storage layout validated by
 *     @openzeppelin/hardhat-upgrades) and announces it. Prints the proposal id.
 *     A BUSINESS upgrade makes every user approve again before L2 serves
 *     their data.
 *
 *   Step 2, execute, after the delay:
 *     GATE_ADDRESS=0x... PROPOSAL_ID=<id> \
 *       npx hardhat run scripts/upgrade.ts --network <network>
 *
 * New state may only be appended. If the new implementation needs one-time
 * initialisation, guard it with `reinitializer(n)` and pass its calldata
 * through UPGRADE_CALLDATA (the same value in both steps).
 */
async function main() {
  const gateAddress = process.env.GATE_ADDRESS;
  if (!gateAddress) throw new Error("Set GATE_ADDRESS to the deployed UpgradeGate");
  const gate = await ethers.getContractAt("UpgradeGate", gateAddress);
  const calldata = process.env.UPGRADE_CALLDATA ?? "0x";

  if (process.env.PROPOSAL_ID) {
    const id = BigInt(process.env.PROPOSAL_ID);
    await (await gate.execute(id, calldata)).wait();
    console.log("Executed proposal", id.toString(), "- upgrade epoch is now", (await gate.upgradeEpoch()).toString());
    return;
  }

  const proxyAddress = process.env.PROXY_ADDRESS;
  if (!proxyAddress) throw new Error("Set PROXY_ADDRESS to the deployed proxy address");
  const category = process.env.CATEGORY === "BUSINESS" ? 1 : 0;

  const AssetRegistryV2 = await ethers.getContractFactory("AssetRegistry");
  const implementation = await upgrades.prepareUpgrade(proxyAddress, AssetRegistryV2, { kind: "uups" });
  const tx = await gate.propose(implementation as string, calldata, category);
  const receipt = await tx.wait();
  const event = receipt!.logs
    .map((l: any) => { try { return gate.interface.parseLog(l); } catch { return null; } })
    .find((e: any) => e?.name === "UpgradeAnnounced");
  console.log("Announced proposal", event!.args.id.toString());
  console.log("  Implementation:", implementation);
  console.log("  Category:      ", category === 1 ? "BUSINESS" : "MAINTENANCE");
  console.log("  Executable at: ", new Date(Number(event!.args.executableAt) * 1000).toISOString());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
