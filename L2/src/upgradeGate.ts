import { ethers } from 'ethers';
import * as fs from 'fs';
import { config } from './config';

const GATE_ABI = [
  'function isCurrent(address user) view returns (bool)',
  'function implementation() view returns (address)',
];
// ERC-1967 implementation slot of the proxy.
const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

const CACHE_MS = 3000;

interface GateContext { gate: ethers.Contract; provider: ethers.JsonRpcProvider; proxy: string }
let ctx: GateContext | null | undefined;
// Only positive answers are cached, so an approval takes effect at once while a new upgrade locks within CACHE_MS.
const cache = new Map<string, number>();

// The gate address comes from the deployment file, not from the registry, so a
// registry implementation cannot point L2 at a different (or no) gate.
function getContext(): GateContext | null {
  if (ctx !== undefined) return ctx;
  try {
    const raw = JSON.parse(fs.readFileSync(config.deploymentFile, 'utf8'));
    const gateInfo = raw.contracts?.UpgradeGate;
    if (!gateInfo?.address) { ctx = null; return ctx; }
    const provider = new ethers.JsonRpcProvider(config.l1WsUrl.replace(/^ws(s)?:\/\//, 'http$1://'));
    ctx = { gate: new ethers.Contract(gateInfo.address, GATE_ABI, provider), provider, proxy: raw.contracts.AssetRegistry.address };
  } catch {
    ctx = null;
  }
  return ctx;
}

export type UpgradeStatus = 'current' | 'approval-required' | 'not-via-gate';

// 'not-via-gate': the proxy's implementation is not the one the gate installed, so an upgrade
// bypassed the gate. No approval can fix that, so nobody is served until it is resolved.
// An unreachable L1 is reported as 'approval-required', never as current.
export async function upgradeStatus(user: string): Promise<UpgradeStatus> {
  const c = getContext();
  if (!c) return 'current';
  const key = user.toLowerCase();
  const at = cache.get(key);
  if (at && Date.now() - at < CACHE_MS) return 'current';
  try {
    const [slot, installed, approved] = await Promise.all([
      c.provider.getStorage(c.proxy, IMPLEMENTATION_SLOT),
      (c.gate as any).implementation() as Promise<string>,
      (c.gate as any).isCurrent(user) as Promise<boolean>,
    ]);
    if (ethers.getAddress('0x' + slot.slice(26)) !== ethers.getAddress(installed)) return 'not-via-gate';
    if (!approved) return 'approval-required';
  } catch {
    return 'approval-required';
  }
  cache.set(key, Date.now());
  return 'current';
}

export const isUpgradeCurrent = async (user: string) => (await upgradeStatus(user)) === 'current';

export async function upgradeLockedBody(user: string) {
  return (await upgradeStatus(user)) === 'not-via-gate'
    ? { error: 'The platform contract was changed outside the upgrade gate. Nothing is served until this is resolved.', code: 'UPGRADE_NOT_VIA_GATE' }
    : { error: 'Locked until you approve the current platform upgrade.', code: 'UPGRADE_APPROVAL_REQUIRED' };
}
