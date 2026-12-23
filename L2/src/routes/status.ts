import { Router } from 'express';
import type { KeyStore } from '../keyStore';
import { upgradeStatus } from '../upgradeGate';

export function statusRouter(keyStore: KeyStore): Router {
  const router = Router();

  // GET /status/upgrade/:user
  // Whether L2 would serve this user: 'current', 'approval-required' or 'not-via-gate'.
  router.get('/upgrade/:user', async (req, res) => {
    res.json({ status: await upgradeStatus(req.params.user) });
  });

  // GET /status/:user
  // Returns erasure status for a user: how many keys exist, how many destroyed.
  router.get('/:user', (req, res) => {
    const user = req.params.user.toLowerCase();
    const allTxIds = keyStore.getUserTxIds(user);
    const destroyedTxIds = keyStore.getDestroyedTxIds(user);

    res.json({
      user,
      totalKeys: allTxIds.length,
      destroyedKeys: destroyedTxIds.length,
      activeKeys: allTxIds.length - destroyedTxIds.length,
      erasureComplete: allTxIds.length > 0 && destroyedTxIds.length === allTxIds.length,
    });
  });

  return router;
}
