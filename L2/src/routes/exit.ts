import { Router } from 'express';
import { submitSignedExit, SignedExitError } from '../signedExit';

export function exitRouter(): Router {
  const router = Router();

  // POST /exit  { user, deadline, signature }
  // Free-of-charge RTBF exit. The user signs an EIP-712 ExitRequest in their
  // wallet (no transaction, no gas) and this route submits it on-chain as the
  // admin. Key destruction and the erasure attestation then follow from the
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

  return router;
}
