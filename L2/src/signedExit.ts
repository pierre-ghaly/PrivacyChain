import { ethers } from 'ethers';
import { getServiceSigner, sendAsService } from './serviceSigner';
import { loadDeployment } from './l1Client';

const EXIT_TYPES = {
  ExitRequest: [
    { name: 'user', type: 'address' },
    { name: 'deadline', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
};

export class SignedExitError extends Error {}

const ERC1271_MAGIC = '0x1626ba7e';
const erc1271 = new ethers.Interface(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);

// Externally owned accounts: recover the signer. Contract wallets (a multisig,
// for instance): ask the wallet itself, as the contract will on-chain.
async function isValidUserSignature(
  provider: ethers.Provider,
  domain: ethers.TypedDataDomain,
  user: string,
  deadline: string,
  nonce: bigint,
  signature: string,
): Promise<boolean> {
  try {
    if ((await provider.getCode(user)) === '0x') {
      return ethers.verifyTypedData(domain, EXIT_TYPES, { user, deadline, nonce }, signature).toLowerCase() === user.toLowerCase();
    }
    const digest = ethers.TypedDataEncoder.hash(domain, EXIT_TYPES, { user, deadline, nonce });
    const out = await provider.call({ to: user, data: erc1271.encodeFunctionData('isValidSignature', [digest, signature]) });
    return out.slice(0, 10).toLowerCase() === ERC1271_MAGIC;
  } catch {
    return false;
  }
}

// Submits a user's signed ExitRequest to the contract (exitUser) as the key service. This starts the
// exit window, and the exit itself runs when the window ends (see exitScheduler.ts). The user
// pays nothing: the signature is the authorization, the platform pays the gas.
// The signature is checked here first so an invalid request never costs a
// transaction; the contract checks it again, which is the check that counts.
export async function submitSignedExit(user: string, deadline: string, signature: string): Promise<string> {
  if (!ethers.isAddress(user)) throw new SignedExitError('user must be a valid address.');
  if (!/^\d+$/.test(deadline)) throw new SignedExitError('deadline must be a unix timestamp in seconds.');
  if (!ethers.isHexString(signature) || signature.length <= 2) throw new SignedExitError('signature must be a non-empty hex string.');

  const signer = getServiceSigner();
  const { address, abi } = loadDeployment();
  const { chainId } = await signer.provider!.getNetwork();
  const domain = { name: 'PrivacyChain AssetRegistry', version: '1', chainId, verifyingContract: address };

  const contract = new ethers.Contract(address, abi, signer);
  // The user signs over their cancellation count, so an old signature stops working once they cancel.
  const nonce: bigint = await (contract as any).exitCancellations(user);
  if (!(await isValidUserSignature(signer.provider!, domain, user, deadline, nonce, signature))) {
    throw new SignedExitError('Signature was not made by the user.');
  }

  try {
    const tx = await sendAsService<ethers.ContractTransactionResponse>(() => (contract as any).exitUser(user, deadline, signature));
    await tx.wait();
    return tx.hash;
  } catch (err: any) {
    signer.reset();
    throw new SignedExitError(err?.reason ?? err?.shortMessage ?? err?.message ?? 'Exit transaction failed.');
  }
}

// Submits the exit of a user whose inactivity the contract can verify. The contract refuses it for anyone else,
// and a static call first keeps a refused request from costing a transaction.
export async function submitInactivityExit(user: string): Promise<string> {
  if (!ethers.isAddress(user)) throw new SignedExitError('user must be a valid address.');
  const signer = getServiceSigner();
  const { address, abi } = loadDeployment();
  const contract = new ethers.Contract(address, abi, signer) as any;
  try {
    await contract.exitUser.staticCall(user, 0, '0x');
    const tx = await sendAsService<ethers.ContractTransactionResponse>(() => contract.exitUser(user, 0, '0x'));
    await tx.wait();
    return tx.hash;
  } catch (err: any) {
    signer.reset();
    throw new SignedExitError(err?.reason ?? err?.shortMessage ?? err?.message ?? 'Exit transaction failed.');
  }
}
