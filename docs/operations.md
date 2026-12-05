# Operations Runbook

## Runtime and test commands

Use Node.js 22 or newer, matching the `engines` declaration and the locked OpenAI SDK requirement. From a clean checkout, install the lockfile exactly and run the standard suite:

```sh
npm ci
npm test
```

`npm test` copies top-level JavaScript files and `tests/` into a new temporary project for each legacy `test_*.js` script, giving every script a fresh data area. It then creates a separate sandbox for `*.test.js`, run with Node's test runner at concurrency 1. The runner does not copy `.env` or runtime data, removes secret-like inherited environment variables, and supplies a fixed test-only backup key. Each sandbox is removed on completion; the copy includes the current `tests/test_quota_limits.js` source.

The GitHub Actions workflow uses Node 22, `npm ci`, `npm test`, and a production dependency audit that fails on high-or-higher findings. The workflow file is not active until pushed to GitHub; repository branch-protection settings are not changed here.

## Backup encryption key

`createBackupArchive()` requires `BACKUP_ENCRYPTION_KEY`. It accepts exactly 32 key bytes encoded as 64 hexadecimal characters or canonical Base64. Missing, malformed, or incorrectly sized keys cause backup generation to fail closed; there is no plaintext fallback.

Generate a fresh 256-bit key when provisioning a deployment:

```sh
node -p "require('node:crypto').randomBytes(32).toString('hex')"
```

Save the value directly in the deployment's secret manager and inject it as `BACKUP_ENCRYPTION_KEY` at runtime. For local development, keep it only in the ignored `.env` file and restrict that file to the account running the application (for example, `chmod 600 .env`). This runbook does not modify `.env`. Never commit the key, include it in a backup, or store it beside the archive. Keep a protected copy of each key version separately from the archives; losing a key makes backups encrypted with it unrecoverable. Rotating the key does not re-encrypt old archives.

The backup helper serializes `users.json`, full `providers.json`, full `panel_config.json`, `learn.json`, and `metadata.json` into a ZIP payload, then encrypts it with AES-256-GCM. The authenticated envelope is versioned and begins with `OEBK`; delivered files end in `.zip.enc`. Provider API keys and panel configuration (including the password hash) are inside the ciphertext, so treat the encrypted archive as sensitive and protect its storage and transfer. The encrypted file is not itself an ordinary ZIP and must be decrypted before inspection or restoration.

### Current admin-download status

The helper, Telegram delivery, and admin download route use the encrypted `.zip.enc` format with `application/octet-stream`. The dashboard button also labels the download `.zip.enc`. Do not treat the opaque encrypted bytes as an ordinary ZIP; follow the decryption steps below before inspecting or restoring it.

The latest full `npm test` run on 2026-11-25 with Node v24.22.1 passed on the current snapshot: all 8 legacy scripts passed, including `test_quota_limits.js` (56/56) and `test_routing_timeout.js` (67/67), and the serial Node-test group passed 57/57. Earlier failures before the runtime and fixture updates are historical, not the current status.

## Decrypt and restore

Use a private working directory with restrictive permissions. Load the matching `BACKUP_ENCRYPTION_KEY` from the secret manager into the current process environment; do not paste the key into the command line or shell history. The example writes the decrypted ZIP with exclusive creation and mode `0600`, so it will not overwrite an existing file:

```sh
install -d -m 700 /secure/backup-restore
BACKUP_ENCRYPTED_PATH=/secure/backups/gampangbot-backup.zip.enc \
BACKUP_DECRYPTED_PATH=/secure/backup-restore/gampangbot-backup.zip \
node <<'NODE'
const fs = require('node:fs');
const { decryptBuffer, getEncryptionKeyFromEnv } = require('./secure_storage');

const inputPath = process.env.BACKUP_ENCRYPTED_PATH;
const outputPath = process.env.BACKUP_DECRYPTED_PATH;
if (!inputPath || !outputPath) throw new Error('Set both backup path variables');

const zip = decryptBuffer(fs.readFileSync(inputPath), getEncryptionKeyFromEnv());
if (zip.length < 4 || zip.readUInt32LE(0) !== 0x04034b50) {
  throw new Error('Decrypted payload is not a ZIP archive');
}
fs.writeFileSync(outputPath, zip, { flag: 'wx', mode: 0o600 });
NODE
```

A wrong key, truncated envelope, or modified ciphertext should fail authentication rather than produce a usable archive. Check the ZIP before extraction, then extract to a fresh private staging directory—not directly into the live `data/` directory:

```sh
unzip -t /secure/backup-restore/gampangbot-backup.zip
unzip -l /secure/backup-restore/gampangbot-backup.zip
install -d -m 700 /secure/backup-restore/staging
unzip -d /secure/backup-restore/staging /secure/backup-restore/gampangbot-backup.zip
```

Confirm the listing contains only the expected root-level `users.json`, `providers.json`, `panel_config.json`, `learn.json`, and `metadata.json`. Stop the application before restoring. First make a separate protected copy of the current `data/` directory; then copy the validated state files into place and restrict them (for example, `chmod 600 data/users.json data/providers.json data/panel_config.json data/learn.json`). Start the service and verify login, provider configuration, and user records. Keep decrypted files and staging directories protected, and securely remove them when no longer needed. Test a restore in a separate instance before relying on it for production recovery.

## Admin panel exposure

The accepted panel risk is intentionally unchanged: the fresh-install password is `123456`, the panel listener binds to all interfaces, and the application does not enforce HTTPS or the cookie `Secure` attribute. Change the password immediately, restrict port 5050 at the host/network firewall or private VPN, and do not expose the panel directly to the public internet. A reverse proxy alone does not protect a directly reachable HTTP listener. HTTPS/Secure-cookie enforcement and listener binding remain outside this task's exception.

### Trusted reverse proxy and `TRUST_PROXY`

Leave `TRUST_PROXY` unset (or set it to `false`) for direct access. Set it to exactly `true` only when port 5050 is reachable exclusively through a trusted reverse proxy that overwrites or sanitizes `X-Forwarded-For` so its first entry is a proxy-verified client IP. When enabled, the panel uses that first entry for IP-based login rate limiting; if clients can reach the panel directly or the proxy preserves a client-supplied first entry, the header can be spoofed. This setting only affects client-IP resolution—it does not bind the panel to localhost, add HTTPS, or enable the cookie `Secure` attribute. Local loopback and test-mode requests also trust the header for development and tests.

The port-3000 HTTP response is a liveness signal only; it does not establish that Telegram polling or AI providers are ready. Monitor application logs and provider probes separately.

## Dependency advisory status

The current lockfile still reports four moderate advisories in the `request` / `request-promise` transitive chain under `node-telegram-bot-api@0.66.0`. The available npm remediation requires a major upgrade to Telegram client 2.x, which is deliberately not forced here. Re-check advisories before a planned dependency upgrade. CI runs `npm audit --omit=dev --audit-level=high`, so high and critical production findings fail the gate while the known moderate findings remain visible for follow-up.
