import { ethers } from 'ethers';
import { config } from './config';
import { getAdminSigner } from './adminSigner';
import { loadDeployment } from './l1Client';

// An exit waits out its window on L1 and cannot run itself. This loop finalises every scheduled
// exit once the chain's clock reaches its deadline, signing as the admin. Anyone allowed by the
// contract (the user, any admin) can finalise as well, so a stopped L2 never blocks an erasure.
// State is rebuilt from the chain at start, so a restart loses nothing.
export function startExitScheduler(): void {
  const signer = getAdminSigner();
  const { address, abi } = loadDeployment();
  const contract = new ethers.Contract(address, abi, signer) as any;
  const pending = new Set<string>();
  let scannedTo = -1;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const head = await signer.provider!.getBlockNumber();
      if (head > scannedTo) {
        const events = await contract.queryFilter(contract.filters.ExitScheduled(), scannedTo + 1, head);
        for (const e of events) pending.add((e as ethers.EventLog).args[0].toLowerCase());
        scannedTo = head;
      }
      for (const user of [...pending]) {
        const [due] = await contract.pendingExit(user);
        if (due === 0n) {
          pending.delete(user);
          continue;
        }
        // The contract compares against the timestamp of the block that will include the call, so a
        // dry run answers "is it due" correctly even on a chain that has produced no block lately.
        try {
          await contract.finalizeExit.staticCall(user);
        } catch {
          continue;
        }
        try {
          await (await contract.finalizeExit(user)).wait();
          console.log(`[L2] Finalised exit for ${user}`);
          pending.delete(user);
        } catch (err: any) {
          signer.reset();
          console.error(`[L2] finalizeExit failed for ${user}:`, err?.shortMessage ?? err?.message ?? err);
        }
      }
    } catch (err: any) {
      console.warn('[L2] Exit scheduler tick failed (will retry):', err?.shortMessage ?? err?.message ?? err);
    } finally {
      running = false;
    }
  };

  setInterval(tick, config.exitPollMs);
  void tick();
}
