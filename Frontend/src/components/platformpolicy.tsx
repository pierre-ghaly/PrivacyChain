'use client';
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { keccak256 } from "viem";
import { useReadContract, useReadContracts, useWriteContract } from "wagmi";
import { Card } from "@/components/card";
import { ASSET_REGISTRY_ADDRESS, ASSET_REGISTRY_ABI, UPGRADE_GATE_ADDRESS, UPGRADE_GATE_ABI } from "@/contracts";
import { errorMessage, formatDuration } from "@/lib/format";

const MAX_EXIT_WINDOW_SECONDS = 30 * 86400;
const UNITS = { seconds: 1, minutes: 60, hours: 3600, days: 86400 } as const;
type Unit = keyof typeof UNITS;

// Exit window and the number of cancellations a user gets before they pay for their own exit request.
export function ExitPolicyCard() {
  const { writeContractAsync } = useWriteContract();
  const { data: windowData, refetch: refetchWindow } = useReadContract({ address: ASSET_REGISTRY_ADDRESS, abi: ASSET_REGISTRY_ABI, functionName: 'exitWindow' });
  const { data: freeData, refetch: refetchFree } = useReadContract({ address: ASSET_REGISTRY_ADDRESS, abi: ASSET_REGISTRY_ABI, functionName: 'freeCancellations' });
  const currentWindow = Number((windowData as bigint | undefined) ?? 0n);
  const currentFree = Number((freeData as bigint | undefined) ?? 0n);

  const [amount, setAmount] = useState("");
  const [unit, setUnit] = useState<Unit>("days");
  const [free, setFree] = useState("");
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    const nextWindow = amount === "" ? currentWindow : Math.round(Number(amount) * UNITS[unit]);
    const nextFree = free === "" ? currentFree : Number(free);
    if (!Number.isFinite(nextWindow) || nextWindow < 0 || !Number.isInteger(nextFree) || nextFree < 0) {
      toast.error("Enter a window of zero or more and a whole number of free cancellations.");
      return;
    }
    if (nextWindow > MAX_EXIT_WINDOW_SECONDS) {
      toast.error("The exit window cannot exceed 30 days.");
      return;
    }
    setSaving(true);
    const toastId = toast.loading("Updating the exit policy...");
    try {
      await writeContractAsync({
        address: ASSET_REGISTRY_ADDRESS,
        abi: ASSET_REGISTRY_ABI,
        functionName: 'setExitPolicy',
        args: [BigInt(nextWindow), BigInt(nextFree)],
      });
      toast.success("Exit policy updated.", { id: toastId });
      setAmount("");
      setFree("");
      setTimeout(() => { refetchWindow(); refetchFree(); }, 1500);
    } catch (error) {
      toast.error(errorMessage(error, "Update failed."), { id: toastId });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-6 border-gray-50">
      <h3 className="font-bold text-lg text-black mb-1">Exit Policy</h3>
      <p className="text-xs text-gray-400 mb-5 leading-relaxed max-w-2xl">
        An exit waits out the window before it runs, and the user can cancel until then. The window is capped at 30 days, so the
        platform cannot postpone an erasure beyond one month. A window of zero runs the exit at once. Each user may cancel the number
        of times set below at no cost to them. Beyond that, the user submits the exit request themselves and pays the network fee for it.
        There is no penalty and no refusal.
      </p>
      <p className="text-sm text-black mb-4">
        Current: window <span className="font-bold">{formatDuration(currentWindow)}</span>, free cancellations <span className="font-bold">{currentFree}</span>
      </p>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-4">
        <div className="flex gap-2">
          <input
            type="number"
            min={0}
            placeholder="Window"
            className="flex-1 min-w-0 p-3 rounded-xl border border-gray-200 text-sm outline-none focus:border-black"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <select
            className="p-3 rounded-xl border border-gray-200 bg-white text-sm outline-none focus:border-black"
            value={unit}
            onChange={(e) => setUnit(e.target.value as Unit)}
          >
            {Object.keys(UNITS).map(u => <option key={u} value={u}>{u}</option>)}
          </select>
        </div>
        <input
          type="number"
          min={0}
          placeholder="Free cancellations"
          className="p-3 rounded-xl border border-gray-200 text-sm outline-none focus:border-black"
          value={free}
          onChange={(e) => setFree(e.target.value)}
        />
        <button
          onClick={handleSave}
          disabled={saving || (amount === "" && free === "")}
          className="bg-black text-white text-xs font-bold px-4 py-3 rounded-xl hover:bg-gray-800 transition-all disabled:opacity-40"
        >
          Save Exit Policy
        </button>
      </div>
    </Card>
  );
}

const EMPTY_DATA_HASH = keccak256("0x");
const CATEGORY = ["Maintenance", "Business"] as const;

interface ProposalRow {
  id: number;
  implementation: string;
  dataHash: string;
  category: number;
  executableAt: number;
  executed: boolean;
  cancelled: boolean;
}

// Read-only view of the upgrade gate with the two actions an admin can take on an announced upgrade.
// Announcing needs a deployed implementation, so it stays with scripts/upgrade.ts.
export function UpgradeGateCard() {
  const { writeContractAsync } = useWriteContract();
  const gate = { address: UPGRADE_GATE_ADDRESS!, abi: UPGRADE_GATE_ABI } as const;
  const enabled = !!UPGRADE_GATE_ADDRESS;

  const { data: implementation } = useReadContract({ ...gate, functionName: 'implementation', query: { enabled, refetchInterval: 5000 } });
  const { data: minDelay } = useReadContract({ ...gate, functionName: 'minDelay', query: { enabled } });
  const { data: epoch } = useReadContract({ ...gate, functionName: 'upgradeEpoch', query: { enabled, refetchInterval: 5000 } });
  const { data: countData } = useReadContract({ ...gate, functionName: 'proposalCount', query: { enabled, refetchInterval: 5000 } });
  const count = Number((countData as bigint | undefined) ?? 0n);
  const ids = Array.from({ length: Math.min(count, 5) }, (_, i) => count - i);

  const { data: proposalData, refetch: refetchProposals } = useReadContracts({
    contracts: ids.map(id => ({ ...gate, functionName: 'proposals', args: [BigInt(id)] })),
    query: { enabled: enabled && ids.length > 0, refetchInterval: 5000 },
  });
  const proposals: ProposalRow[] = ids.flatMap((id, i) => {
    const r = proposalData?.[i]?.result as readonly [string, string, number, bigint, boolean, boolean] | undefined;
    return r ? [{ id, implementation: r[0], dataHash: r[1], category: Number(r[2]), executableAt: Number(r[3]), executed: r[4], cancelled: r[5] }] : [];
  });

  const [busyId, setBusyId] = useState<number | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 5000);
    return () => clearInterval(timer);
  }, []);
  const act = async (id: number, functionName: 'execute' | 'cancel') => {
    setBusyId(id);
    const toastId = toast.loading(functionName === 'execute' ? "Executing the upgrade..." : "Cancelling the upgrade...");
    try {
      await writeContractAsync({
        ...gate,
        functionName,
        args: functionName === 'execute' ? [BigInt(id), "0x"] : [BigInt(id)],
      });
      toast.success(functionName === 'execute' ? "Upgrade executed." : "Upgrade cancelled.", { id: toastId });
      setTimeout(() => refetchProposals(), 1500);
    } catch (error) {
      toast.error(errorMessage(error, "Action failed."), { id: toastId });
    } finally {
      setBusyId(null);
    }
  };

  if (!enabled) return null;

  return (
    <Card className="p-6 border-gray-50">
      <h3 className="font-bold text-lg text-black mb-1">Upgrade Gate</h3>
      <p className="text-xs text-gray-400 mb-5 leading-relaxed max-w-2xl">
        Every contract upgrade is announced first and can run only after the delay. A business upgrade makes every existing user approve
        the new version before L2 serves their data again. A maintenance upgrade does not. Announce an upgrade with the upgrade script,
        then execute it here once the delay has passed.
      </p>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-5">
        <div className="p-3 bg-gray-50 border border-gray-100 rounded-xl md:col-span-2">
          <span className="text-[9px] font-bold uppercase text-gray-400 block mb-0.5">Installed implementation</span>
          <span className="text-[11px] font-mono break-all text-black">{String(implementation ?? "")}</span>
        </div>
        <div className="p-3 bg-gray-50 border border-gray-100 rounded-xl">
          <span className="text-[9px] font-bold uppercase text-gray-400 block mb-0.5">Delay / business epoch</span>
          <span className="text-sm text-black font-semibold">
            {formatDuration(Number((minDelay as bigint | undefined) ?? 0n))} / {String(epoch ?? 0n)}
          </span>
        </div>
      </div>
      {proposals.length === 0 ? (
        <p className="text-xs text-gray-400 italic">No upgrade has been announced.</p>
      ) : (
        <div className="space-y-2">
          {proposals.map(p => {
            const pending = !p.executed && !p.cancelled;
            const ready = pending && now >= p.executableAt;
            const plainCalldata = p.dataHash === EMPTY_DATA_HASH;
            return (
              <div key={p.id} className="flex flex-col md:flex-row md:items-center justify-between gap-3 p-3 border border-gray-100 rounded-xl">
                <div className="min-w-0">
                  <p className="text-xs font-bold text-black">
                    #{p.id} {CATEGORY[p.category]} upgrade{' '}
                    <span className="font-normal text-gray-400">
                      {p.executed ? "executed" : p.cancelled ? "cancelled" : ready ? "ready to execute" : `executable after ${new Date(p.executableAt * 1000).toLocaleString()}`}
                    </span>
                  </p>
                  <p className="text-[10px] font-mono text-gray-400 break-all">{p.implementation}</p>
                  {pending && !plainCalldata && (
                    <p className="text-[10px] text-amber-700 mt-1">This upgrade carries initialisation calldata, so it is executed with the upgrade script.</p>
                  )}
                </div>
                {pending && (
                  <div className="flex gap-2 shrink-0">
                    <button
                      onClick={() => act(p.id, 'execute')}
                      disabled={!ready || !plainCalldata || busyId === p.id}
                      className="bg-black text-white text-xs font-bold px-3 py-2 rounded-lg hover:bg-gray-800 transition-all disabled:opacity-40"
                    >
                      Execute
                    </button>
                    <button
                      onClick={() => act(p.id, 'cancel')}
                      disabled={busyId === p.id}
                      className="bg-white border border-red-300 text-red-600 text-xs font-bold px-3 py-2 rounded-lg hover:bg-red-50 transition-all disabled:opacity-40"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
