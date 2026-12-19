import { ethers } from 'ethers';
import { config } from './config';

// One signer, one in-process nonce counter, for every transaction L2 sends as
// the admin (recordErasureProof, exitUser). Two signers on the same
// account would race on the nonce. It goes over HTTP so it is unaffected by
// the event listener tearing down and rebuilding its WebSocket provider.
let signer: ethers.NonceManager | null = null;

export function getAdminSigner(): ethers.NonceManager {
  if (!signer) {
    const url = config.l1WsUrl.replace(/^ws(s)?:\/\//, 'http$1://');
    const provider = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: true, cacheTimeout: -1 });
    provider.pollingInterval = 50;
    signer = new ethers.NonceManager(new ethers.Wallet(config.adminPrivateKey, provider));
  }
  return signer;
}
