import { Router } from 'express';
import type { KeyStore } from '../keyStore';
import { requireAuth } from '../auth';
import { isUpgradeCurrent, upgradeLockedBody } from '../upgradeGate';
import { recoverData } from '../l3Client';

const REFUSALS = {
  NOT_FOUND: [404, 'No key was ever derived for this transaction.'],
  NOT_OWNER: [403, 'This transaction does not belong to you.'],
  STILL_LIVE: [409, 'The key is still live, so the data can be read normally.'],
  NOT_EXPORTED: [403, 'No nonce was exported for this transaction before the key was destroyed.'],
  NOT_RECOVERABLE: [403, 'The key was destroyed by a transfer or a rejection, so it cannot be recovered.'],
  BAD_NONCE: [400, 'The nonce must be 64 hex characters.'],
} as const;

// Recovery is opt-in and user-held. Before exiting, the owner exports the nonce
// of the keys they want to keep the option on. L2 deletes its own copy at exit,
// so afterwards only a user who kept the nonce can re-open the data.
export function recoveryRouter(keyStore: KeyStore): Router {
  const router = Router();

  // POST /recovery/export  { txIds? }  (all live keys when omitted)
  router.post('/export', requireAuth, async (req, res) => {
    const { txIds } = req.body as { txIds?: string[] };
    if (txIds !== undefined && !Array.isArray(txIds)) {
      res.status(400).json({ error: 'txIds must be an array.' });
      return;
    }
    if (!(await isUpgradeCurrent(req.authAddress!))) {
      res.status(423).json(await upgradeLockedBody(req.authAddress!));
      return;
    }
    res.json({ exports: keyStore.exportNonces(req.authAddress!, txIds) });
  });

  // GET /recovery/exported  -> txIds the caller has exported a nonce for
  router.get('/exported', requireAuth, (req, res) => {
    res.json({ txIds: keyStore.getExportedTxIds(req.authAddress!) });
  });

  // POST /recovery/retrieve  { txId, nonce, cid? | dataType? }
  router.post('/retrieve', requireAuth, async (req, res) => {
    const { txId, nonce, cid, dataType } = req.body as { txId?: string; nonce?: string; cid?: string; dataType?: string };
    if (!txId || !nonce || (!cid && !dataType)) {
      res.status(400).json({ error: 'txId, nonce and one of cid or dataType are required.' });
      return;
    }
    if (!(await isUpgradeCurrent(req.authAddress!))) {
      res.status(423).json(await upgradeLockedBody(req.authAddress!));
      return;
    }
    const r = keyStore.recoveryKey(txId, req.authAddress!, nonce);
    if (!r.ok) {
      const [status, error] = REFUSALS[r.reason];
      res.status(status).json({ error, reason: r.reason });
      return;
    }
    const { status, body } = await recoverData({ txId, key: r.key.toString('hex'), cid, dataType });
    res.status(status).json(body);
  });

  return router;
}
