import { Router, type Response } from 'express';
import { getBytes } from '../ipfs.js';
import { decryptData } from '../crypto.js';
import { fetchKey } from '../l2Client.js';
import { getCid } from '../cidStore.js';

// Shared by both routes below: fetches the encrypted blob before checking
// the key, so a destroyed-key response can still show the blob exists —
// the core cryptographic-erasure demo.
async function respondWithDecrypted(
  res: Response,
  cid: string,
  txId: string,
  extra: Record<string, unknown> = {},
  suppliedKey?: Buffer,
): Promise<void> {
  let encryptedBlob: Buffer;
  try {
    encryptedBlob = await getBytes(cid);
  } catch {
    res.status(404).json({ error: 'CID not found in local IPFS store.', cid });
    return;
  }

  const key = suppliedKey ?? await fetchKey(txId);
  if (!key) {
    res.status(410).json({
      error: 'Cryptographic erasure complete — decryption key has been destroyed.',
      cid,
      txId,
      note: 'The encrypted blob still exists on IPFS but is computationally inaccessible.',
    });
    return;
  }

  try {
    const plaintext = decryptData(encryptedBlob, key);
    const data = JSON.parse(plaintext.toString('utf8'));
    res.json({ ok: true, cid, txId, ...extra, data });
  } catch {
    if (suppliedKey) {
      res.status(403).json({ error: 'The supplied key does not decrypt this data.' });
      return;
    }
    res.status(500).json({ error: 'Decryption failed — data may be corrupted.' });
  }
}

export function retrieveRouter(): Router {
  const router = Router();

  // GET /retrieve/:cid?txId=<txId>
  // By-CID lookup — the only option for images, since one txId can
  // reference several image CIDs (no dataType-level uniqueness for them).
  router.get('/:cid', async (req, res) => {
    const { cid } = req.params;
    const txId = req.query.txId as string | undefined;

    if (!txId) {
      res.status(400).json({ error: 'txId query param is required.' });
      return;
    }

    await respondWithDecrypted(res, cid, txId);
  });

  // GET /retrieve/by-tx/:txId?dataType=USER_PII|ASSET_METADATA
  // Resolves the CID internally via L3's own index, so callers never need
  // to know or handle a raw CID for the metadata case. L3 is fully
  // self-contained for this lookup; L2 doesn't track CIDs.
  router.get('/by-tx/:txId', async (req, res) => {
    const { txId } = req.params;
    const dataType = req.query.dataType as string | undefined;

    if (!dataType) {
      res.status(400).json({ error: 'dataType query param is required.' });
      return;
    }

    const cid = getCid(txId, dataType);
    if (!cid) {
      res.status(404).json({ error: 'No data stored for this (txId, dataType) pair.', txId, dataType });
      return;
    }

    await respondWithDecrypted(res, cid, txId, { dataType });
  });

  // POST /retrieve/recover  { txId, key, cid? , dataType? }
  // Decrypts with a key L2 re-derived from a user-held nonce, instead of
  // fetching one from L2. Reached only through L2's /recovery/retrieve.
  router.post('/recover', async (req, res) => {
    const { txId, key, cid, dataType } = req.body as { txId?: string; key?: string; cid?: string; dataType?: string };
    if (!txId || !key || (!cid && !dataType)) {
      res.status(400).json({ error: 'txId, key and one of cid or dataType are required.' });
      return;
    }
    const target = cid ?? getCid(txId, dataType!);
    if (!target) {
      res.status(404).json({ error: 'No data stored for this (txId, dataType) pair.', txId, dataType });
      return;
    }
    await respondWithDecrypted(res, target, txId, dataType ? { dataType } : {}, Buffer.from(key, 'hex'));
  });

  return router;
}
