'use client';
import { ConnectButton } from '@rainbow-me/rainbowkit';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useAccount, useReadContract, useWriteContract } from 'wagmi';
import { useEffect, useState } from 'react';
import { keccak256, toHex } from 'viem';
import { ASSET_REGISTRY_ADDRESS, ASSET_REGISTRY_ABI, UPGRADE_GATE_ADDRESS, UPGRADE_GATE_ABI, L2_SERVER_URL } from '@/contracts';

const ADMIN_ROLE_HASH = keccak256(toHex("ADMIN_ROLE")) as `0x${string}`;

export default function Navbar() {
  const { address, isConnected } = useAccount();
  const pathname = usePathname();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // Same on-chain hasRole(ADMIN_ROLE, ...) check every admin page itself
  // uses — a hardcoded address comparison here would silently exclude any
  // second address the role gets granted to.
  const { data: isAdminRole } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'hasRole',
    args: address ? [ADMIN_ROLE_HASH, address] : undefined,
    query: { enabled: mounted && isConnected && !!address }
  });

  // Only evaluate wallet state after client mount to avoid SSR/client mismatch
  const isAdmin = mounted && isConnected && !!address && !!isAdminRole;

  // Plain view read, no wallet needed — lets a fully disconnected visitor's
  // navbar reflect the platform's current Explorer access mode too.
  const { data: explorerAccessMode } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'explorerAccessMode',
    query: { enabled: mounted },
  });
  const isExplorerPublic = Number(explorerAccessMode ?? 0) === 1;
  const canBrowseExplorer = isAdmin || isExplorerPublic;

  // After a BUSINESS upgrade L2 serves no data for this account until it approves the new version.
  const { writeContractAsync } = useWriteContract();
  const [approving, setApproving] = useState(false);
  const { data: isCurrent, refetch: refetchCurrent } = useReadContract({
    address: UPGRADE_GATE_ADDRESS,
    abi: UPGRADE_GATE_ABI,
    functionName: 'isCurrent',
    args: address ? [address] : undefined,
    query: { enabled: mounted && isConnected && !!address && !!UPGRADE_GATE_ADDRESS, refetchInterval: 10000 },
  });
  const needsApproval = mounted && isConnected && isCurrent === false;

  // An upgrade that bypassed the gate cannot be fixed by an approval: L2 serves nobody until the platform resolves it.
  const [bypassed, setBypassed] = useState(false);
  useEffect(() => {
    if (!mounted || !isConnected || !address) return;
    let live = true;
    const check = async () => {
      try {
        const res = await fetch(`${L2_SERVER_URL}/status/upgrade/${address}`);
        if (res.ok && live) setBypassed(((await res.json()) as { status: string }).status === 'not-via-gate');
      } catch {
        // L2 unreachable: nothing to report here.
      }
    };
    check();
    const timer = setInterval(check, 10000);
    return () => { live = false; clearInterval(timer); };
  }, [mounted, isConnected, address]);

  // A scheduled exit makes the account private until it runs or is cancelled.
  const { data: pendingExitData } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'pendingExit',
    args: address ? [address] : undefined,
    query: { enabled: mounted && isConnected && !!address, refetchInterval: 5000 },
  });
  const exitDue = pendingExitData ? Number((pendingExitData as [bigint, boolean])[0]) : 0;

  const approveUpgrade = async () => {
    setApproving(true);
    try {
      await writeContractAsync({ address: UPGRADE_GATE_ADDRESS!, abi: UPGRADE_GATE_ABI, functionName: 'approve' });
      await refetchCurrent();
    } finally {
      setApproving(false);
    }
  };

  return (
    <>
    {mounted && isConnected && bypassed && (
      <div className="px-8 py-3 bg-red-50 border-b border-red-200 text-sm text-red-900">
        The platform contract was changed outside the upgrade gate. Nothing is served, and no approval can fix it, until the platform resolves this.
      </div>
    )}
    {exitDue > 0 && (
      <div className="flex items-center justify-between gap-4 px-8 py-3 bg-red-50 border-b border-red-200 text-sm text-red-900">
        <span>An exit is scheduled for {new Date(exitDue * 1000).toLocaleString()}. Your assets and transactions are private to other users until then.</span>
        <Link href="/dashboard/settings" className="text-xs font-bold border border-red-900 px-3 py-1.5 rounded-md hover:bg-red-900 hover:text-white transition-all">
          Review
        </Link>
      </div>
    )}
    {needsApproval && (
      <div className="flex items-center justify-between gap-4 px-8 py-3 bg-amber-50 border-b border-amber-200 text-sm text-amber-900">
        <span>The platform was upgraded. Your assets stay hidden, and your data is not served, until you approve the new version.</span>
        <button
          onClick={approveUpgrade}
          disabled={approving}
          className="text-xs font-bold border border-amber-900 px-3 py-1.5 rounded-md hover:bg-amber-900 hover:text-white transition-all disabled:opacity-50"
        >
          {approving ? 'Approving...' : 'Approve Upgrade'}
        </button>
      </div>
    )}
    <nav className="flex items-center justify-between px-8 py-5 border-b border-gray-100 bg-white">
      <div className="flex items-center gap-12">
        <Link href="/" className="text-xl font-semibold tracking-tight text-black">
          PrivacyChain<span className="text-gray-400">.</span>
        </Link>

        {mounted && isConnected && (
          <div className="hidden md:flex items-center gap-8">
            <Link 
              href="/dashboard" 
              className={`text-sm font-medium transition-colors ${pathname === '/dashboard' ? 'text-black' : 'text-gray-400 hover:text-black'}`}
            >
              My Assets
            </Link>
            <Link 
              href="/dashboard/transfers" 
              className={`text-sm font-medium transition-colors ${pathname === '/dashboard/transfers' ? 'text-black' : 'text-gray-400 hover:text-black'}`}
            >
              Transfers
            </Link>
            <Link 
              href="/dashboard/settings" 
              className={`text-sm font-medium transition-colors ${pathname === '/dashboard/settings' ? 'text-black' : 'text-gray-400 hover:text-black'}`}
            >
              Settings
            </Link>
            
            {canBrowseExplorer && (
            <Link
              href="/dashboard/explorer"
              className={`text-sm font-medium transition-colors ${pathname === '/dashboard/explorer' ? 'text-black' : 'text-gray-400 hover:text-black'}`}
            >
              Explorer
            </Link>
            )}

            {isAdmin && (
              <Link
                href="/admin"
                className={`text-sm font-bold transition-colors ${pathname === '/admin' ? 'text-red-600' : 'text-red-400 hover:text-red-600'}`}
              >
                Admin Panel
              </Link>
            )}
          </div>
        )}

        {/* A fully disconnected visitor still gets an Explorer link when the
            platform allows anonymous browsing — the connected-only block
            above never renders for them. */}
        {mounted && !isConnected && isExplorerPublic && (
          <div className="hidden md:flex items-center gap-8">
            <Link
              href="/dashboard/explorer"
              className={`text-sm font-medium transition-colors ${pathname === '/dashboard/explorer' ? 'text-black' : 'text-gray-400 hover:text-black'}`}
            >
              Explorer
            </Link>
          </div>
        )}
      </div>

      <div className="flex items-center gap-6">
        {mounted && isConnected && isAdmin && (
          <Link 
            href="/admin/create" 
            className="text-xs font-bold text-black border border-black px-3 py-1.5 rounded-md hover:bg-black hover:text-white transition-all"
          >
            + Mint New Asset
          </Link>
        )}
        
        <ConnectButton showBalance={false} chainStatus="none" />
      </div>
    </nav>
    </>
  );
}