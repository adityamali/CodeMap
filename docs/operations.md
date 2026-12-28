# CodeMap operations

## Release and rollback

Build on Node 24 with npm ci. Run the cloud workflow and bash tests/recovery.sh. On a machine linked to the intended Vercel project, push the reviewed commit to its release branch and run bash scripts/deploy.sh. It deploys a Git archive and attaches the commit to the deployment metadata. Verify X-CodeMap-Release against the release branch on /healthz. Check /readyz and sign in to a test workspace. Confirm map and pinned file reads, agent revocation and denial after logout.

For failures, stop promotion and restore the previous verified deployment in Vercel. Preserve the database and audit protections. Check compatibility and key availability before rollback. A release predating shared workflow storage cannot safely serve workflow writes. Suspend those writes during rollback and reconcile them before reopening.

## Access

The existing site uses NetGarage and GitHub. Dedicated customer deployments require **a separate database, secrets and deployment per organization**. Switching a shared database between tenants is unsupported. Set CODEMAP_ORGANIZATION, CODEMAP_REQUIRE_AUTH=1 and GitHub self service with no static workspaces. Use the default issuer or set CODEMAP_OIDC_ISSUER to a customer HTTPS issuer with same-origin discovery endpoints, RS256, client secret basic, PKCE and UserInfo. Supply its registered client credentials in the existing NETGARAGE_AUTH_CLIENT_ID and NETGARAGE_AUTH_CLIENT_SECRET settings.

After npm run compile-tests, run node scripts/directory.cjs policy.json with the matching server environment. Review counts and repeat with --apply to replace membership. Store this file outside Git. Example policy follows.

```json
{
  "issuer": "https://auth.netgarage.in/api/oidc",
  "teams": [{"name": "engineering", "installations": [12345]}],
  "members": [{"subject": "provider-subject", "role": "developer", "teams": ["engineering"]}]
}
```

Viewers can read team installations. Developers can additionally reindex and create read grants. Admins can enroll and manage. GitHub access remains mandatory and sensitive mutations still require GitHub admin rights. Omitted members lose access on the next request. Changes in role or team policy rotate the affected membership generations and require a fresh login and agent credentials. Use the reconciliation CLI for joiners and leavers. There is no SCIM endpoint. Check that other teams cannot enumerate your installation or read its source before opening access.

## Audit and incident response

Apply both SQL migrations in sequence on a new project. The audit namespace records permitted workspace requests and administrative requests. Database triggers also record changes to sessions, accounts, agents, directories, registrations, memory and workflows. An admission entry records intent. Use mutation records and platform status codes to confirm outcomes. The application role cannot rewrite or remove the log. Privileged database administrators control the trigger. Keep separate retention-controlled copies for independent evidence. The 200-event UI history is a convenience view.

Assign an incident lead and a backup operator before onboarding. Monitor readiness, 401/403 spikes, 429/5xx rates, function timeouts, storage growth, audit ingestion and successful backup age. The default shared limit is 600 authorized workspace requests per minute per workspace, configurable with CODEMAP_REQUESTS_PER_MINUTE. Configure edge controls separately for unauthenticated traffic. Rate limits do not guarantee throughput. Rehearse expected concurrency, repository sizes and cold starts on an isolated staging project before agreeing to service levels.

For suspected disclosure, restrict affected traffic, suspend runner dispatch and revoke affected grants or GitHub installation access. Preserve logs, timestamps and release identifiers without secrets. Check audit history, assess affected repositories and coordinate notifications with the incident lead. Verify revocation and recovery before reopening. Document cause, impact, timeline and prevention steps.

For planned hosted key rotation, drain old instances, configure the former key as CODEMAP_PREVIOUS_CONNECTIONS_KEY and supply a fresh CODEMAP_CONNECTIONS_KEY. Set CODEMAP_STATE_DIR to a private local directory and run node scripts/rotate.cjs using protected server credentials. Re-run to verify, test access and remove the former key. Keep both keys during interrupted migrations. If credentials may have been exposed, revoke and reissue upstream authorization as well.

## Recovery

Proposed targets for initial review are at most 24 hours of data loss and restoration within four hours. No production objective is verified until backup scheduling, monitoring and a timed restore drill are complete.

Use protected libpq settings PGHOST, PGDATABASE, PGUSER, a private password file and verified TLS. Set CODEMAP_BACKUP_RECIPIENT to the verified GPG recipient fingerprint. Keep its private key outside the backup host. Schedule bash scripts/backup.sh DIRECTORY on a trusted machine after approving an off-site encrypted destination and retention policy. Copy only completed .dump.gpg files. Monitor age, space and exit status. Protect backup integrity with restricted write access and immutable object versions. The export covers codemap_records. Preserve the Git revision, configuration and secrets separately.

Restore only trusted archives to a fresh, isolated database. Apply the initial hosted_records migration only. Set PGHOST and PGDATABASE to the recovery target. Use an encrypted temporary volume and run bash scripts/restore.sh BACKUP_FILE TARGET_DATABASE. This checks for an empty destination, restores data, clears sessions, agents, organization access and linked GitHub credentials, and installs the audit trigger. Reconcile directory and repository permissions, deletions since backup, running jobs and billing before serving requests. Reconnect GitHub and reissue agent credentials. Verify snapshot reads and negative access tests before routing traffic. Record backup time, data loss, duration and discrepancies. Run bash tests/recovery.sh with PostgreSQL utilities and GPG for an isolated synthetic rehearsal.
