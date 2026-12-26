import { Router } from 'express';
import { submitSignedExit, submitInactivityExit, SignedExitError } from '../signedExit';
import { requireAuth } from '../auth';
import { isAdminL1 } from '../l1Client';

export function exitRouter(): Router {
  const router = Router();

  // POST /exit  { user, deadline, signature }
  // Free-of-charge RTBF exit. The user signs an EIP-712 ExitRequest in their
  // wallet (no transaction, no gas) and this route submits it on-chain as the
  // key service. Key destruction and the erasure attestation then follow from the
  // contract's events exactly as for any other exit. The signature is the
  // authentication, so no session is needed.
  router.post('/', async (req, res) => {
    const { user, deadline, signature } = req.body as { user?: string; deadline?: string; signature?: string };
    if (!user || !deadline || !signature) {
      res.status(400).json({ error: 'user, deadline and signature are required.' });
      return;
    }
    try {
      const txHash = await submitSignedExit(user, String(deadline), signature);
      res.json({ ok: true, txHash });
    } catch (err: any) {
      res.status(err instanceof SignedExitError ? 400 : 500).json({ error: err?.message ?? 'Exit failed.' });
    }
  });

  // POST /exit/inactive  { user }
  // An administrator asks the key service to run the exit of a user whose inactivity the contract can
  // prove. The contract itself refuses the call for any user who is not provably inactive.
  router.post('/inactive', requireAuth, async (req, res) => {
    if (!(await isAdminL1(req.authAddress!))) {
      res.status(403).json({ error: 'Admin role required.' });
      return;
    }
    const { user } = req.body as { user?: string };
    if (!user) {
      res.status(400).json({ error: 'user is required.' });
      return;
    }
    try {
      const txHash = await submitInactivityExit(user);
      res.json({ ok: true, txHash });
    } catch (err: any) {
      res.status(err instanceof SignedExitError ? 400 : 500).json({ error: err?.message ?? 'Exit failed.' });
    }
  });

  return router;
}
