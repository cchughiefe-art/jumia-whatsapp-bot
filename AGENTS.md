# Source of truth and deployment rules

GitHub main in cchughiefe-art/jumia-whatsapp-bot is the canonical source for application code, dependency lockfiles, updater code, release compatibility and operating documentation.

- Implement and review durable fixes in this repository. Commit them to main before deploying. Never leave a server-only code fix; reconcile an emergency change into GitHub before declaring the task complete.
- Deploy the immutable commit selected from GitHub main through auto-update.mjs. Preserve blob verification, npm ci, the test suite, schema compatibility, exact-release readiness and the safe rollback path. Never bypass these checks to force a release.
- The root auto-update.mjs is a bootstrap copy: the running parent does not automatically replace itself from a staged application's updater. For updater changes, install the exact repository file, compare its bytes, then perform a controlled restart and verify the worker's release and health. Do not claim ordinary application auto-updates also upgrade the parent updater.
- Keep credentials, .env, database, WhatsApp authentication/session data, recovery keys, backups, tenant information and runtime update state out of Git. GitHub governs code; the live database and private configuration govern business state.
- Do not start a second worker against the production database/session. Respect leases and reconcile uncertain external writes instead of repeating them.
- On completion, report the canonical commit, applicable checks and verified deployment state. Distinguish repository changes from changes that have actually reached the running server.
