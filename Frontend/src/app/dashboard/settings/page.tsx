'use client';
import { Card } from "@/components/card";
import { useState, useEffect } from "react";
import { toast } from "sonner";
import { isAddress } from "viem";
import { useReadContract, useWriteContract, useAccount, useSignMessage, useSignTypedData, useChainId } from "wagmi";
import { ASSET_REGISTRY_ADDRESS, ASSET_REGISTRY_ABI, L2_SERVER_URL } from "@/contracts";
import { getAuthHeader } from "@/lib/l2Auth";
import { formatDuration } from "@/lib/format";
import { DataRecovery } from "@/components/datarecovery";

export default function SettingsPage() {
  const { address } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const { signMessageAsync } = useSignMessage();
  const { signTypedDataAsync } = useSignTypedData();
  const chainId = useChainId();
  
  const [confirmAddress, setConfirmAddress] = useState("");
  
  const [assetsPublic, setAssetsPublic] = useState(false);
  const [transactionsPublic, setTransactionsPublic] = useState(false);
  const [inactivePolicy, setInactivePolicy] = useState(2);
  const [beneficiary, setBeneficiary] = useState("");

  const { data: userConfig, refetch: refetchConfig } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'getMyConfig',
    account: address,
    query: {
      enabled: !!address,
      staleTime: 0
    }
  });

  // exitTimestamp > 0 is the only reliable "already exited" signal — see
  // dashboard/page.tsx and admin/page.tsx for the same pattern.
  const { data: exitStatusData, refetch: refetchExitStatus } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'getExitStatus',
    args: address ? [address] : undefined,
    query: { enabled: !!address, refetchInterval: 3000 }
  });
  const hasExited = exitStatusData ? (exitStatusData as [boolean, bigint, boolean])[1] > 0n : false;

  // An exit waits out its window before it runs, and can be cancelled until then.
  const { data: pendingData, refetch: refetchPending } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'pendingExit',
    args: address ? [address] : undefined,
    query: { enabled: !!address, refetchInterval: 3000 }
  });
  const pendingDue = pendingData ? (pendingData as [bigint, boolean])[0] : 0n;
  const { data: cancellationsData, refetch: refetchCancellations } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'exitCancellations',
    args: address ? [address] : undefined,
    query: { enabled: !!address }
  });
  const { data: exitWindowData } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'exitWindow',
  });
  const { data: freeCancellationsData } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'freeCancellations',
  });
  const exitWindowSeconds = Number((exitWindowData as bigint | undefined) ?? 0n);
  const freeCancellations = Number((freeCancellationsData as bigint | undefined) ?? 0n);
  const cancellations = Number((cancellationsData as bigint | undefined) ?? 0n);
  // Beyond the limit the platform no longer submits the exit for the user, who then submits it and pays the network fee.
  const freeLimitUsed = cancellations > freeCancellations;
  const pendingByInactivity = pendingData ? (pendingData as [bigint, boolean])[1] : false;

  const [myPii, setMyPii] = useState<{ realName: string; email: string; address?: string } | null>(null);
  const [piiStatus, setPiiStatus] = useState<'loading' | 'found' | 'erased' | 'not_stored' | 'auth_declined'>('loading');

  // registerUser() is necessarily a user's first-ever transaction, so the
  // first entry in their (append-only) transaction list is the registration txId.
  const { data: myTxIds } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'getUserTransactions',
    args: address ? [address] : undefined,
    account: address,
    query: { enabled: !!address }
  });

  useEffect(() => {
    const txIds = myTxIds as bigint[] | undefined;
    if (!txIds || txIds.length === 0 || !address) return;
    const registrationTxId = txIds[0].toString();

    (async () => {
      setPiiStatus('loading');
      let authHeader: string;
      try {
        authHeader = await getAuthHeader(address, signMessageAsync);
      } catch {
        setPiiStatus('auth_declined');
        return;
      }
      try {
        const dataRes = await fetch(`${L2_SERVER_URL}/l3/data/${registrationTxId}?dataType=USER_PII`, {
          headers: { 'Authorization': authHeader },
        });
        if (dataRes.status === 410) {
          setPiiStatus('erased');
          return;
        }
        if (!dataRes.ok) {
          setPiiStatus('not_stored');
          return;
        }
        const { data } = await dataRes.json();
        setMyPii(data);
        setPiiStatus('found');
      } catch {
        setPiiStatus('not_stored');
      }
    })();
  }, [myTxIds, address, signMessageAsync]);

  const { data: erasureProof } = useReadContract({
    address: ASSET_REGISTRY_ADDRESS,
    abi: ASSET_REGISTRY_ABI,
    functionName: 'getErasureProof',
    args: address ? [address] : undefined,
    query: { enabled: hasExited }
  });

  // Single place to read the on-chain config's current values — used both to
  // seed local state below and, in the two handlers, to detect a no-op save
  // (comparing edited local state back against this instead of a duplicate
  // "last synced" state var that could itself drift out of sync).
  const getOnChainConfig = () => {
    const config = userConfig as any;
    return {
      assetsPublic: (config?.assetsPublic ?? config?.[0] ?? false) as boolean,
      transactionsPublic: (config?.transactionsPublic ?? config?.[1] ?? false) as boolean,
      inactivePolicy: Number(config?.inactivePolicy ?? config?.[2] ?? 2),
      beneficiary: (config?.inactiveBeneficiary ?? config?.[3] ?? "0x0000000000000000000000000000000000000000") as string,
    };
  };

  useEffect(() => {
    if (userConfig) {
      const onChain = getOnChainConfig();

      setAssetsPublic(onChain.assetsPublic);
      setTransactionsPublic(onChain.transactionsPublic);
      setInactivePolicy(onChain.inactivePolicy);

      if (onChain.beneficiary !== "0x0000000000000000000000000000000000000000") {
        setBeneficiary(onChain.beneficiary);
      } else if (onChain.inactivePolicy !== 1) {
        setBeneficiary("");
      }
    }
  }, [userConfig]);

  const handleSaveVisibility = async () => {
    if (pendingDue > 0n) {
      toast.error("Your account is private while an exit is pending. Cancel the exit to change it.");
      return;
    }
    const onChain = getOnChainConfig();
    if (assetsPublic === onChain.assetsPublic && transactionsPublic === onChain.transactionsPublic) {
      toast("No changes to save.");
      return;
    }

    const toastId = toast.loading("Updating privacy settings on-chain...");
    try {
      const tx = await writeContractAsync({
        address: ASSET_REGISTRY_ADDRESS,
        abi: ASSET_REGISTRY_ABI,
        functionName: 'setVisibility',
        args: [assetsPublic, transactionsPublic],
      });
      toast.success("Privacy preferences updated!", { id: toastId });
      setTimeout(() => {
        refetchConfig();
      }, 2000);
    } catch (error: any) {
      toast.error(error.shortMessage || "Transaction failed", { id: toastId });
    }
  };

  const handleSavePolicy = async () => {
    if (inactivePolicy === 1 && !isAddress(beneficiary)) {
      toast.error("Please enter a valid beneficiary wallet address");
      return;
    }

    const targetBeneficiary = inactivePolicy === 1 ? beneficiary : "0x0000000000000000000000000000000000000000";
    const onChain = getOnChainConfig();
    if (inactivePolicy === onChain.inactivePolicy && targetBeneficiary.toLowerCase() === onChain.beneficiary.toLowerCase()) {
      toast("No changes to save.");
      return;
    }

    const toastId = toast.loading("Securing inheritance policy...");
    try {
      await writeContractAsync({
        address: ASSET_REGISTRY_ADDRESS,
        abi: ASSET_REGISTRY_ABI,
        functionName: 'setInactivePolicy',
        args: [inactivePolicy, targetBeneficiary],
      });
      toast.success("Inheritance policy anchored!", { id: toastId });
      setTimeout(() => {
        refetchConfig();
      }, 2000);
    } catch (error: any) {
      toast.error(error.shortMessage || "Transaction failed", { id: toastId });
    }
  };

  const handleExit = async () => {
    if (!isAddress(confirmAddress)) {
      toast.error("Please enter a valid wallet address");
      return;
    }
    
    if (confirmAddress.toLowerCase() !== address?.toLowerCase()) {
      toast.error("The address entered does not match your connected wallet");
      return;
    }

    const toastId = toast.loading('Waiting for your signature...');
    try {
      // Signing is free: no transaction leaves the wallet. The platform
      // submits the signed request on-chain and pays the network fee.
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
      const signature = await signTypedDataAsync({
        domain: { name: 'PrivacyChain AssetRegistry', version: '1', chainId, verifyingContract: ASSET_REGISTRY_ADDRESS },
        types: { ExitRequest: [{ name: 'user', type: 'address' }, { name: 'deadline', type: 'uint256' }, { name: 'nonce', type: 'uint256' }] },
        primaryType: 'ExitRequest',
        message: { user: address as `0x${string}`, deadline, nonce: ((await refetchCancellations()).data as bigint | undefined) ?? 0n },
      });
      toast.loading('Submitting your signed request...', { id: toastId });
      const res = await fetch(`${L2_SERVER_URL}/exit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: address, deadline: deadline.toString(), signature }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `Exit request failed (${res.status})`);
      }
      toast.success('Exit requested. It runs when the cancellation window ends, then your keys are destroyed and the erasure proof anchored automatically.', { id: toastId });
      setConfirmAddress("");
      setTimeout(() => {
        refetchPending();
        refetchExitStatus();
      }, 2000);
    } catch (error: any) {
      toast.error(error.shortMessage || error.message || 'Exit request aborted.', { id: toastId });
    }
  };

  // The user submits the exit and pays the network fee, which is what happens once the free cancellations are used up.
  const handleSelfExit = async () => {
    if (confirmAddress.toLowerCase() !== address?.toLowerCase()) {
      toast.error("The address entered does not match your connected wallet");
      return;
    }
    const toastId = toast.loading('Submitting your exit request...');
    try {
      await writeContractAsync({
        address: ASSET_REGISTRY_ADDRESS,
        abi: ASSET_REGISTRY_ABI,
        functionName: 'requestExit',
      });
      toast.success('Exit requested. It runs when the cancellation window ends.', { id: toastId });
      setConfirmAddress("");
      setTimeout(() => {
        refetchPending();
        refetchExitStatus();
      }, 2000);
    } catch (error: any) {
      toast.error(error.shortMessage || error.message || 'Exit request aborted.', { id: toastId });
    }
  };

  // Any action on the account cancels an exit scheduled for inactivity. Re-saving the current policy changes nothing else.
  const handleKeepAccount = async () => {
    const onChain = getOnChainConfig();
    const toastId = toast.loading('Confirming that your account is in use...');
    try {
      await writeContractAsync({
        address: ASSET_REGISTRY_ADDRESS,
        abi: ASSET_REGISTRY_ABI,
        functionName: 'setInactivePolicy',
        args: [onChain.inactivePolicy, onChain.inactivePolicy === 1 ? onChain.beneficiary : "0x0000000000000000000000000000000000000000"],
      });
      toast.success('Done. The scheduled exit is cancelled.', { id: toastId });
      refetchPending();
      refetchConfig();
    } catch (error: any) {
      toast.error(error.shortMessage || error.message || 'Action failed.', { id: toastId });
    }
  };

  const handleCancelExit = async () => {
    const toastId = toast.loading('Cancelling your exit...');
    try {
      await writeContractAsync({
        address: ASSET_REGISTRY_ADDRESS,
        abi: ASSET_REGISTRY_ABI,
        functionName: 'cancelExit',
      });
      toast.success('Exit cancelled. Your account is active again.', { id: toastId });
      refetchPending();
      refetchCancellations();
    } catch (error: any) {
      toast.error(error.shortMessage || error.message || 'Cancel failed.', { id: toastId });
    }
  };

  return (
    <section className="max-w-4xl mx-auto p-8 space-y-10">
      <div>
        <h1 className="text-4xl font-bold text-black tracking-tight">Settings</h1>
        <p className="text-gray-500 mt-1">Manage your privacy ledger parameters and assets safety.</p>
      </div>

      {/* my registered information — this session's view of own submitted PII */}
      <Card className="p-6 border-gray-100">
        <h2 className="text-black font-bold text-lg mb-1">My Registered Information</h2>
        <p className="text-xs text-gray-400 mb-6">The PII you submitted at registration, decrypted from Layer 3.</p>

        {piiStatus === 'loading' && (
          <div className="h-16 bg-gray-50 rounded-xl animate-pulse" />
        )}
        {piiStatus === 'found' && myPii && (
          <div className="space-y-2">
            <div className="p-3 bg-gray-50 border border-gray-100 rounded-xl">
              <span className="text-[9px] font-bold uppercase text-gray-400 block mb-0.5">Full Name</span>
              <span className="text-sm text-black font-semibold">{myPii.realName}</span>
            </div>
            <div className="p-3 bg-gray-50 border border-gray-100 rounded-xl">
              <span className="text-[9px] font-bold uppercase text-gray-400 block mb-0.5">Email</span>
              <span className="text-sm text-black font-semibold">{myPii.email}</span>
            </div>
            {myPii.address && (
              <div className="p-3 bg-gray-50 border border-gray-100 rounded-xl">
                <span className="text-[9px] font-bold uppercase text-gray-400 block mb-0.5">Address</span>
                <span className="text-sm text-black font-semibold">{myPii.address}</span>
              </div>
            )}
          </div>
        )}
        {piiStatus === 'erased' && (
          <p className="text-xs text-gray-400 italic bg-gray-50 rounded-xl p-4 border border-dashed">
            Your registration data has been cryptographically erased following an RTBF exit.
          </p>
        )}
        {piiStatus === 'auth_declined' && (
          <p className="text-xs text-amber-700 bg-amber-50 rounded-xl p-4 border border-amber-200">
            Signature declined — sign the authorization prompt to view your registered PII.
          </p>
        )}
        {piiStatus === 'not_stored' && (
          <p className="text-xs text-gray-400 italic bg-gray-50 rounded-xl p-4 border border-dashed">
            No PII registered for this account.
          </p>
        )}
      </Card>

      {/* privacy settings container */}
      <Card className="p-6 border-gray-100">
        <h2 className="text-black font-bold text-lg mb-1">Privacy Preferences</h2>
        <p className="text-xs text-gray-400 mb-6">Control what data is visible to other nodes on the registry.</p>
        {pendingDue > 0n && (
          <p className="text-xs text-amber-700 bg-amber-50 rounded-xl p-3 border border-amber-200 mb-4">
            An exit is pending, so your assets and transactions are private to other users for now. If you cancel the exit,
            the settings below return to what they were before.
          </p>
        )}
        <div className="space-y-4 mb-6">
          <label className="flex items-center justify-between p-3 bg-gray-50 rounded-xl border border-gray-100 cursor-pointer">
            <div>
              <span className="text-sm font-bold block text-black">Public Assets Ledger</span>
              <span className="text-xs text-gray-400">Allow other users to see the RWA tokens you own.</span>
            </div>
            <input 
              type="checkbox" 
              className="w-4 h-4 accent-black rounded" 
              checked={assetsPublic}
              disabled={pendingDue > 0n}
              onChange={(e) => setAssetsPublic(e.target.checked)}
            />
          </label>

          <label className="flex items-center justify-between p-3 bg-gray-50 rounded-xl border border-gray-100 cursor-pointer">
            <div>
              <span className="text-sm font-bold block text-black">Public Transaction History</span>
              <span className="text-xs text-gray-400">Make your transfers and operations metadata visible.</span>
            </div>
            <input 
              type="checkbox" 
              className="w-4 h-4 accent-black rounded"
              checked={transactionsPublic}
              disabled={pendingDue > 0n}
              onChange={(e) => setTransactionsPublic(e.target.checked)}
            />
          </label>
        </div>

        <div className="flex justify-end">
          <button 
            onClick={handleSaveVisibility}
            disabled={pendingDue > 0n}
            className="disabled:opacity-40 bg-black text-white text-xs font-bold px-4 py-2 rounded-xl hover:bg-gray-800 transition-all"
          >
            Save Privacy Rules
          </button>
        </div>
      </Card>

      {/* inheritance rule container */}
      <Card className="p-6 border-gray-100">
        <h2 className="text-black font-bold text-lg mb-1">Asset Inheritance & Succession</h2>
        <p className="text-xs text-gray-400 mb-6">Define backup policies if your account becomes inactive or loses its private key access.</p>
        
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-bold text-gray-600">Inactive Policy</label>
            <select 
              className="p-3 rounded-xl border border-gray-200 bg-white text-sm outline-none focus:border-black"
              value={inactivePolicy}
              onChange={(e) => setInactivePolicy(Number(e.target.value))}
            >
              <option value={0}>0 - Transfer to System (Platform Custody)</option>
              <option value={1}>1 - Auto-Transfer to Beneficiary</option>
              <option value={2}>2 - Burn Asset (Permanent Erasure)</option>
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-bold text-gray-600">Beneficiary Address</label>
            <input 
              type="text" 
              placeholder="0x..."
              disabled={inactivePolicy !== 1}
              className="p-3 rounded-xl border border-gray-200 text-sm outline-none focus:border-black disabled:bg-gray-50 disabled:text-gray-400"
              value={beneficiary}
              onChange={(e) => setBeneficiary(e.target.value)}
            />
          </div>
        </div>

        <div className="flex justify-end">
          <button 
            onClick={handleSavePolicy}
            className="bg-black text-white text-xs font-bold px-4 py-2 rounded-xl hover:bg-gray-800 transition-all"
          >
            Update Backup Policy
          </button>
        </div>
      </Card>

      <DataRecovery address={address} hasExited={hasExited} />

      {/* danger zone container */}
      <Card className="border-red-100 bg-red-50/10 p-8 border-2 rounded-2xl">
        <h2 className="text-red-600 font-bold text-xl mb-1">Danger Zone</h2>
        <p className="text-xs text-red-400 mb-5">Account Deactivation & Erasure Protocols</p>
        {hasExited ? (
          <div>
            <p className="text-gray-600 text-sm leading-relaxed mb-4">
              Your account has already exited via the RTBF protocol. Your cryptographic keys were
              destroyed and the erasure proof anchored automatically — there is nothing further to do.
            </p>
            {(() => {
              const proofHash = erasureProof as string | undefined;
              if (!proofHash || proofHash === `0x${'0'.repeat(64)}`) return null;
              return (
                <div className="p-3 bg-gray-50 border border-gray-100 rounded-xl">
                  <span className="text-[9px] font-bold uppercase text-gray-400 block mb-0.5">Recorded Erasure Proof (on-chain)</span>
                  <span className="text-[11px] font-mono break-all text-black">{proofHash}</span>
                </div>
              );
            })()}
          </div>
        ) : pendingDue > 0n ? (
          pendingByInactivity ? (
            <div>
              <p className="text-gray-700 text-sm leading-relaxed mb-2">
                <span className="font-bold">Exit scheduled for inactivity.</span> Your account has been inactive for longer than the
                inactivity period, so an exit is due after {new Date(Number(pendingDue) * 1000).toLocaleString()}.
              </p>
              <p className="text-xs text-gray-400 mb-4">
                Any action on your account cancels it, and this cancellation does not count against your free cancellations.
                Until it runs, your assets and transactions are private to other users.
              </p>
              <button
                onClick={handleKeepAccount}
                className="bg-white border border-red-300 text-red-600 px-6 py-3 rounded-xl font-bold hover:bg-red-50 transition-all text-sm"
              >
                I am still here, keep my account
              </button>
            </div>
          ) : (
            <div>
              <p className="text-gray-700 text-sm leading-relaxed mb-2">
                <span className="font-bold">Exit scheduled.</span> It runs after{' '}
                {new Date(Number(pendingDue) * 1000).toLocaleString()}. Until then your assets and keys are
                untouched, your account is frozen and its assets and transactions are private to other users.
                Cancelling restores your previous privacy settings. It is a transaction you pay for yourself.
              </p>
              <p className="text-xs text-gray-400 mb-4">
                Cancellations so far: {cancellations} of {freeCancellations} free. Once an exit has run, burned or transferred assets cannot come back.
              </p>
              <button
                onClick={handleCancelExit}
                className="bg-white border border-red-300 text-red-600 px-6 py-3 rounded-xl font-bold hover:bg-red-50 transition-all text-sm"
              >
                Cancel Exit
              </button>
            </div>
          )
        ) : (
          <>
            <p className="text-gray-600 text-sm mb-6 leading-relaxed">
              The Exit Protocol deactivates your user status. Your cryptographic keys will be destroyed and an erasure proof anchored automatically.
              It runs after a cancellation window of {formatDuration(exitWindowSeconds)}, and you can cancel until then. While it is pending your account is frozen and private.
              After it has run, it is irreversible.{' '}
              {freeLimitUsed
                ? `You have cancelled ${cancellations} times, above the ${freeCancellations} free cancellations, so you now submit the exit yourself and pay its network fee.`
                : `It is free of charge: you only sign a message, and the platform submits it and pays the network fee. You have used ${cancellations} of ${freeCancellations} free cancellations.`}
            </p>

            <div className="flex flex-col gap-4">
              <input
                type="text"
                placeholder="Confirm by typing your wallet address"
                className="p-3 rounded-xl border border-red-200 outline-none focus:ring-2 focus:ring-red-500 bg-white text-sm"
                value={confirmAddress}
                onChange={(e) => setConfirmAddress(e.target.value)}
              />
              {freeLimitUsed ? (
                <button
                  onClick={handleSelfExit}
                  className="bg-red-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-red-700 shadow-md shadow-red-600/10 transition-all text-sm"
                >
                  Request Exit (you pay the network fee)
                </button>
              ) : (
                <button
                  onClick={handleExit}
                  className="bg-red-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-red-700 shadow-md shadow-red-600/10 transition-all text-sm"
                >
                  Sign and Request Exit (Free)
                </button>
              )}
            </div>
          </>
        )}
      </Card>
    </section>
  );
}