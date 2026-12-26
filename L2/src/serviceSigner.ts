import { ethers } from 'ethers';
import { config } from './config';

// One signer, one in-process nonce counter, for every transaction L2 sends as
// the key service (exitUser, finalizeExit, recordErasureProof). Two signers on the same
// account would race on the nonce. It goes over HTTP so it is unaffected by
// the event listener tearing down and rebuilding its WebSocket provider.
let signer: ethers.NonceManager | null = null;

export function getServiceSigner(): ethers.NonceManager {
  if (!signer) {
    const url = config.l1WsUrl.replace(/^ws(s)?:\/\//, 'http$1://');
    const provider = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: true, cacheTimeout: -1 });
    provider.pollingInterval = 50;
    signer = new ethers.NonceManager(new ethers.Wallet(config.servicePrivateKey, provider));
  }
  return signer;
}

const isStaleNonce = (err: any) => err?.code === 'NONCE_EXPIRED' || /nonce (has already been used|too low)/i.test(err?.message ?? '');

// The service account can also send transactions from a wallet, which leaves the in-process counter behind the
// chain. A reset and one retry resynchronise it.
export async function sendAsService<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (err) {
    if (!isStaleNonce(err)) throw err;
    getServiceSigner().reset();
    return send();
  }
}
