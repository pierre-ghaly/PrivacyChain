import { ethers, upgrades, network } from "hardhat";
import type { AssetRegistry } from "../typechain-types";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

export interface Row {
  group: string;
  label: string;
  n?: number;
  gas: number | null;
  note?: string;
}

export interface System {
  registry: AssetRegistry;
  admin: HardhatEthersSigner;
  service: HardhatEthersSigner;
  system: HardhatEthersSigner;
  users: HardhatEthersSigner[];
  proxyDeployGas: number;
  implDeployGas: number;
  implSizeBytes: number;
}

// Scenarios call this to get a fresh deployment. Features that add contracts
// (stake vault, upgrade gate) extend this one function so every scenario
// measures the same full system.
export async function deploySystem(): Promise<System> {
  const [admin, system, ...rest] = await ethers.getSigners();
  const service = rest[rest.length - 1];
  const users = rest.slice(0, -1);
  const Factory = await ethers.getContractFactory("AssetRegistry");

  const impl = await Factory.deploy();
  const implReceipt = await impl.deploymentTransaction()!.wait();
  const implSizeBytes = (await ethers.provider.getCode(await impl.getAddress())).length / 2 - 1;

  const registry = (await upgrades.deployProxy(
    Factory,
    [admin.address, system.address],
    { initializer: "initialize", kind: "uups" },
  )) as unknown as AssetRegistry;
  await registry.waitForDeployment();
  const proxyReceipt = await registry.deploymentTransaction()!.wait();
  await (await registry.grantRole(await registry.SERVICE_ROLE(), service.address)).wait();

  return {
    registry,
    admin,
    service,
    system,
    users,
    proxyDeployGas: Number(proxyReceipt!.gasUsed),
    implDeployGas: Number(implReceipt!.gasUsed),
    implSizeBytes,
  };
}

export async function gasOf(tx: Promise<any>): Promise<number> {
  const receipt = await (await tx).wait();
  return Number(receipt.gasUsed);
}

// Runs fn against a chain state that is rolled back afterwards, so scenarios
// cannot influence each other's gas (cold vs warm storage, array lengths).
export async function isolated<T>(fn: () => Promise<T>): Promise<T> {
  const id = await network.provider.send("evm_snapshot");
  try {
    return await fn();
  } finally {
    await network.provider.send("evm_revert", [id]);
  }
}

export async function onboard(sys: System, user: HardhatEthersSigner): Promise<void> {
  await sys.registry.connect(user).registerUser();
  await sys.registry.connect(sys.admin).approveUser(user.address);
}

// Creates and approves n assets owned by `user`. Returns their ids.
export async function giveAssets(sys: System, user: HardhatEthersSigner, n: number): Promise<bigint[]> {
  const ids: bigint[] = [];
  for (let i = 0; i < n; i++) {
    await sys.registry.connect(user).createAsset(`Asset-${i}`);
    const id = (await sys.registry.nextAssetId()) - 1n;
    await sys.registry.connect(sys.admin).approveAsset(id);
    ids.push(id);
  }
  return ids;
}

// Least-squares gas = base + perUnit * n
export function linearFit(points: { n: number; gas: number }[]): { base: number; perUnit: number; r2: number } {
  const k = points.length;
  const sx = points.reduce((a, p) => a + p.n, 0);
  const sy = points.reduce((a, p) => a + p.gas, 0);
  const sxx = points.reduce((a, p) => a + p.n * p.n, 0);
  const sxy = points.reduce((a, p) => a + p.n * p.gas, 0);
  const perUnit = (k * sxy - sx * sy) / (k * sxx - sx * sx);
  const base = (sy - perUnit * sx) / k;
  const mean = sy / k;
  const ssTot = points.reduce((a, p) => a + (p.gas - mean) ** 2, 0);
  const ssRes = points.reduce((a, p) => a + (p.gas - (base + perUnit * p.n)) ** 2, 0);
  return { base, perUnit, r2: ssTot === 0 ? 1 : 1 - ssRes / ssTot };
}
