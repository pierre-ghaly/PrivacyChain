import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config();

const dbMasterKeyHex = process.env.L2_DB_MASTER_KEY ?? '0'.repeat(64);
if (dbMasterKeyHex.length !== 64) {
  throw new Error('L2_DB_MASTER_KEY must be exactly 64 hex characters (32 bytes)');
}

export const config = {
  port: parseInt(process.env.L2_PORT ?? '3001', 10),
  l1WsUrl: process.env.L1_WS_URL ?? 'ws://127.0.0.1:8545',
  l3Url: process.env.L3_URL ?? 'http://127.0.0.1:3002',
  masterSalt: process.env.L2_MASTER_SALT ?? 'privacychain-dev-salt-change-in-production',
  dbPath: process.env.L2_DB_PATH ?? path.join(__dirname, '..', '.data', 'keys.db'),
  dbMasterKey: Buffer.from(dbMasterKeyHex, 'hex'),
  servicePrivateKey: process.env.L2_SERVICE_PRIVATE_KEY
    ?? '0xde9be858da4a475276426320d5e9262ecfc3ba460bfac56360bfa6c4c28b4ee0',
  deploymentFile: process.env.DEPLOYMENT_FILE
    ?? path.resolve(__dirname, '..', '..', '..', 'shared', 'deployments', 'localhost.json'),
  // JSON body limit for /l3/images (base64 of a 10 MB image is about 13.4 MB).
  imageBodyLimit: process.env.L2_IMAGE_BODY_LIMIT ?? '14mb',
  // How often L2 checks whether a scheduled exit has reached the end of its window.
  exitPollMs: parseInt(process.env.L2_EXIT_POLL_MS ?? '5000', 10),
  authSessionTtlMs: parseInt(process.env.L2_AUTH_SESSION_TTL_MS ?? '3600000', 10),
  // Must match L3's L3_INTERNAL_KEY exactly — see L3/src/config.ts.
  l3InternalKey: process.env.L3_INTERNAL_KEY
    ?? 'dev-only-l2-l3-shared-secret-change-in-production',
};
