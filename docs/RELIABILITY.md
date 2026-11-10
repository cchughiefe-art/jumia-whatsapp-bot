# Reliability operation and recovery

The process uses one live SQLite lease and one WhatsApp session. Do not start replicas against copied sessions/databases.

- `/livez`: process responsive and no scheduler task has exceeded its execution deadline. The independent updater watchdog checks every 15 seconds, allows two minutes for startup, requires three failed checks and limits recovery to three restarts/hour with ten minutes between restarts. Recovery respects the database lease and existing write reconciliation.
- `/readyz`: deployment initialization complete. A vendor's historic failed alert does not prevent safe code deployment.
- `/healthz`: service health including Telegram polling, WhatsApp state, owner and seller scan freshness, failed replies on both transports, queue ages, unconfirmed writes, backup verification and disk pressure.
- Authenticated `/ops`: detailed safe operational metadata. Keep HEALTH_HOST on loopback; do not expose these routes or credentials publicly.

A permanent Telegram 4xx payload/destination rejection becomes dead rather than holding subsequent commands. 408, 409, 425, 429 and transport/server failures remain retryable, with exponential backoff and at most twelve failed attempts. Dead items remain inspectable. Message delivery retries never resubmit Jumia mutations.

The owner receives durable incident and recovery notices through the existing Telegram and WhatsApp destinations. A failed channel is retried while the other channel can report. A one-minute grace reduces flapping; permanent failed deliveries and critical storage pressure report immediately. Reminders are limited to six-hour intervals. If the host itself is offline, its own notification processes cannot run; independent host monitoring/standby infrastructure is a separate deployment decision.

The updater keeps the current release, the recorded rollback release and a third recent managed release. It retains three pre-release database snapshots. It only prunes recognized `.updates` caches with a matching `.ready` marker and expected code files; symlinks, arbitrary folders and live data are excluded. Physical free space and the host quota are both checked before staging. STORAGE_LIMIT_MB defaults to 10240 for the current 10 GiB Nervox plan; update it when the host quota changes. A 512 MiB staging reserve is kept.

Local backups are produced approximately every six hours (checked hourly), with fourteen managed snapshots retained. A full recovery bundle contains database/WhatsApp session state and startup configuration, compressed and authenticated-encrypted with the existing DATA_KEY. The plaintext key is not sent in the Telegram backup. Each bundle is restored into an isolated temporary directory, decrypted and integrity/audit checked without starting the bot or connecting any external service; the drill copy is then removed.

The encrypted bundle is uploaded to the existing bot owner's Telegram account, downloaded through the Bot API, and SHA-256 compared before recording a verified off-host receipt. The download-verification size limit is 19 MiB. If backups approach this limit, provision a larger private destination and test its readback before switching; a failed or missing receipt is surfaced as a health incident. No paid broadcast or new payment commitment is enabled.

Keep the original recovery key separately from the encrypted Telegram documents. The server writes a private `DATA_DIR/recovery-key.txt` for secure owner export. Anyone with both this key and a bundle can decrypt the credentials; never paste either key or plaintext configuration into chats, logs or tickets.

Restore a downloaded bundle with the original DATA_KEY available securely:

    node --env-file-if-exists=.env src/recovery.js restore /private/snapshot.recovery.enc

Set RESTORE_PARENT to a private destination. This creates a new verified directory with the database and `.env`, clears stale leases/confirmation actions and sets DATA_DIR to the restored directory. It does not start another WhatsApp connection or bot. Stop the old worker and preserve its files before promoting a restore. Recover the matching release from the private repository, reconcile uncertain writes and verify all connections before accepting new mutations. The original database is not overwritten.

Transport acceptance does not establish arrival/read status. A crash after external acceptance can duplicate a message/document. Full-host failover remains manual; the encrypted backup and key support recovery rather than a promise of uninterrupted availability.
