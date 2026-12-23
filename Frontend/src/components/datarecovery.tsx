'use client';
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useSignMessage } from "wagmi";
import { Card } from "@/components/card";
import { L2_SERVER_URL } from "@/contracts";
import { getAuthHeader } from "@/lib/l2Auth";
import { errorMessage } from "@/lib/format";

interface NonceExport { txId: string; nonce: string }

const DATA_TYPES = ["USER_PII", "ASSET_METADATA", "FINANCIAL_ASSERTION"] as const;

// Recovery is opt-in: the owner exports the nonces of the keys to keep the option on before exiting.
// L2 deletes its own copy at exit, so afterwards only a user who kept the nonce can reopen the data.
export function DataRecovery({ address, hasExited }: { address?: string; hasExited: boolean }) {
  const { signMessageAsync } = useSignMessage();
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const [txIdsInput, setTxIdsInput] = useState("");
  const [busy, setBusy] = useState(false);

  const [loaded, setLoaded] = useState<NonceExport[]>([]);
  const [txId, setTxId] = useState("");
  const [nonce, setNonce] = useState("");
  const [dataType, setDataType] = useState<(typeof DATA_TYPES)[number]>("USER_PII");
  const [recovered, setRecovered] = useState<unknown>(null);

  const authHeader = async () => getAuthHeader(address!, signMessageAsync);

  const refreshExported = async () => {
    if (!address || hasExited) return;
    try {
      const res = await fetch(`${L2_SERVER_URL}/recovery/exported`, { headers: { Authorization: await authHeader() } });
      if (res.ok) setExportedCount(((await res.json()) as { txIds: string[] }).txIds.length);
    } catch {
      // The count is informational, so a declined signature or an unreachable L2 simply leaves it blank.
    }
  };

  useEffect(() => {
    refreshExported();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, hasExited]);

  const handleExport = async () => {
    const ids = txIdsInput.split(/[\s,]+/).filter(Boolean);
    if (ids.some(id => !/^\d+$/.test(id))) {
      toast.error("Transaction IDs are plain numbers, separated by commas.");
      return;
    }
    setBusy(true);
    const toastId = toast.loading("Exporting nonces...");
    try {
      const res = await fetch(`${L2_SERVER_URL}/recovery/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: await authHeader() },
        body: JSON.stringify(ids.length > 0 ? { txIds: ids } : {}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `Export failed (${res.status})`);
      const exports = body.exports as NonceExport[];
      if (exports.length === 0) {
        toast("There is nothing to export for those transactions.", { id: toastId });
        return;
      }
      const file = new Blob([JSON.stringify({ address, exportedAt: new Date().toISOString(), exports }, null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = `privacychain-nonces-${address!.slice(0, 8)}.json`;
      link.click();
      URL.revokeObjectURL(link.href);
      toast.success(`Exported ${exports.length} nonce${exports.length === 1 ? "" : "s"}. Keep the file private.`, { id: toastId });
      refreshExported();
    } catch (error) {
      toast.error(errorMessage(error, "Export failed."), { id: toastId });
    } finally {
      setBusy(false);
    }
  };

  const handleLoadFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as { exports?: NonceExport[] };
      const rows = (parsed.exports ?? []).filter(r => r && typeof r.txId === "string" && typeof r.nonce === "string");
      if (rows.length === 0) throw new Error("empty");
      setLoaded(rows);
      setTxId(rows[0].txId);
      setNonce(rows[0].nonce);
    } catch {
      toast.error("This file does not contain exported nonces.");
    }
  };

  const handleRecover = async () => {
    if (!txId || !nonce) {
      toast.error("Enter the transaction ID and the nonce, or load your export file.");
      return;
    }
    setBusy(true);
    setRecovered(null);
    const toastId = toast.loading("Recovering...");
    try {
      const res = await fetch(`${L2_SERVER_URL}/recovery/retrieve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: await authHeader() },
        body: JSON.stringify({ txId, nonce: nonce.trim(), dataType }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `Recovery failed (${res.status})`);
      setRecovered(body.data ?? body);
      toast.success("Data recovered.", { id: toastId });
    } catch (error) {
      toast.error(errorMessage(error, "Recovery failed."), { id: toastId });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-6 border-gray-100">
      <h2 className="text-black font-bold text-lg mb-1">Data Recovery</h2>
      {!hasExited ? (
        <>
          <p className="text-xs text-gray-400 mb-4 leading-relaxed">
            Exiting destroys the keys to your data, and L2 deletes its own copy of each key&apos;s secret nonce. If you want the option to
            reopen some of your data later, export the nonces now and keep the file somewhere private. Whoever holds the file can
            reopen that data, so you are responsible for it. Data whose key was destroyed by a transfer or a rejection cannot be recovered.
          </p>
          <div className="flex flex-col gap-3 mb-4">
            <label className="text-xs font-bold text-gray-600">Transaction IDs to export (leave empty to export all)</label>
            <input
              type="text"
              placeholder="e.g. 3, 7, 12"
              className="p-3 rounded-xl border border-gray-200 text-sm outline-none focus:border-black"
              value={txIdsInput}
              onChange={(e) => setTxIdsInput(e.target.value)}
            />
          </div>
          <div className="flex items-center justify-between">
            <span className="text-xs text-gray-400">
              {exportedCount === null ? "" : `Exported so far: ${exportedCount} transaction${exportedCount === 1 ? "" : "s"}`}
            </span>
            <button
              onClick={handleExport}
              disabled={busy || !address}
              className="bg-black text-white text-xs font-bold px-4 py-2 rounded-xl hover:bg-gray-800 transition-all disabled:opacity-40"
            >
              Export Nonces
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="text-xs text-gray-400 mb-4 leading-relaxed">
            Your keys were destroyed at exit. If you exported nonces before, load the file (or enter a transaction ID and its nonce) to
            reopen that data. The recovery works only for data whose key your own exit destroyed.
          </p>
          <div className="flex flex-col gap-3 mb-4">
            <input
              type="file"
              accept="application/json"
              className="text-xs text-gray-500"
              onChange={(e) => handleLoadFile(e.target.files?.[0])}
            />
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {loaded.length > 0 ? (
                <select
                  className="p-3 rounded-xl border border-gray-200 bg-white text-sm outline-none focus:border-black"
                  value={txId}
                  onChange={(e) => {
                    setTxId(e.target.value);
                    setNonce(loaded.find(r => r.txId === e.target.value)?.nonce ?? "");
                  }}
                >
                  {loaded.map(r => <option key={r.txId} value={r.txId}>Transaction {r.txId}</option>)}
                </select>
              ) : (
                <input
                  type="text"
                  placeholder="Transaction ID"
                  className="p-3 rounded-xl border border-gray-200 text-sm outline-none focus:border-black"
                  value={txId}
                  onChange={(e) => setTxId(e.target.value)}
                />
              )}
              <input
                type="text"
                placeholder="Nonce (64 hex characters)"
                className="p-3 rounded-xl border border-gray-200 text-sm font-mono outline-none focus:border-black md:col-span-1"
                value={nonce}
                onChange={(e) => setNonce(e.target.value)}
              />
              <select
                className="p-3 rounded-xl border border-gray-200 bg-white text-sm outline-none focus:border-black"
                value={dataType}
                onChange={(e) => setDataType(e.target.value as (typeof DATA_TYPES)[number])}
              >
                {DATA_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
          </div>
          <div className="flex justify-end">
            <button
              onClick={handleRecover}
              disabled={busy || !address}
              className="bg-black text-white text-xs font-bold px-4 py-2 rounded-xl hover:bg-gray-800 transition-all disabled:opacity-40"
            >
              Recover Data
            </button>
          </div>
          {recovered !== null && (
            <pre className="mt-4 p-3 bg-gray-50 border border-gray-100 rounded-xl text-[11px] overflow-x-auto text-black">
              {JSON.stringify(recovered, null, 2)}
            </pre>
          )}
        </>
      )}
    </Card>
  );
}
