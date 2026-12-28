# Vercel and Supabase hosting

CodeMap uses Vercel Hobby for the website and Node.js API, and a separate Supabase Free project for server-side application records. The canonical origin is https://codemap.netgarage.in. The existing NetGarage identity provider remains responsible for sign-in. Supabase Auth does not replace it.

## Configuration

Production variables live in Vercel as Secret values. Never commit credentials or export them into client code.

- Set SUPABASE_URL and SUPABASE_SECRET_KEY for the CodeMap project.
- Set CODEMAP_PUBLIC_ORIGIN to https://codemap.netgarage.in and CODEMAP_REQUIRE_AUTH to 1.
- Configure NETGARAGE_AUTH_ISSUER, NETGARAGE_AUTH_CLIENT_ID and NETGARAGE_AUTH_CLIENT_SECRET using the separate production registration.
- Preserve CODEMAP_CONNECTIONS_KEY across deployments. Replacing it prevents existing GitHub connections from being read.
- Configure the existing CODEMAP_GITHUB_* settings and CODEMAP_GITHUB_SELF_SERVICE=1.

The exact callbacks are https://codemap.netgarage.in/auth/callback and https://codemap.netgarage.in/github/ui/callback. GitHub installation setup returns to https://codemap.netgarage.in/github/ui/installed.

The first migration in supabase/migrations creates codemap_records with RLS enabled. Anonymous and authenticated browser roles have no table privileges or policies. Only the server key can read and mutate records. GitHub connection credentials retain the existing authenticated encryption implementation. Sessions, OAuth transactions, agent grants and repository registrations are shared across function instances. OAuth transactions are consumed atomically. Account updates use optimistic concurrency, and GitHub refreshes coordinate across instances.

## Runtime

Vercel routes API requests to api/index.js. The cloud build produces its bundled implementation and static workspace assets. Node 24 is required. Functions run in Dublin near the Supabase project's Ireland region. Background polling is disabled in Vercel. Authorized workspace requests build a missing repository index within the request, and warm instances reuse their local checkout. Large repositories remain subject to function duration, temporary disk, GitHub API and free-tier limits.

Repository indexed sources and generated graphs are persisted as private, compressed, commit-pinned snapshots in `codemap_records`; `/tmp` is a disposable serving cache. Each snapshot includes the exact indexed file contents and graph revision. A cold function restores the saved snapshot before checking GitHub. Active use checks for upstream changes at most every five minutes, and manual Reindex requests persist across instances. Refresh failures preserve the last good snapshot. The current and two previous graph versions remain available so open file views can stay pinned to their graph revision. Superseded source chunks receive a 24-hour reader grace period before pruning on subsequent snapshot writes. Explicit repository disconnect removes its published snapshots. Indexed-file exclusions, source size limits, existing account authorization and GitHub repository permission checks still apply. The single-instance Docker deployment remains available for a persistent local filesystem. The hosted adapter shares account and connection records, repository registrations, source/graph snapshots and agent grants. New hosted memory, conversation receipts and workflow state use shared records. Existing temporary files from previous function instances cannot be recovered automatically. Sessions are credential-bound and expire after 24 hours.

## Free plans

No paid database, compute upgrade or credit-card purchase is required by this configuration. Keep both projects on their free plans. Free-tier quotas and Supabase inactivity pausing still apply. Do not configure artificial keep-alive traffic. Vercel Hobby remains subject to its personal and non-commercial usage terms.

## Verification

Run npm run test:cloud for backend regression coverage, including one-time transaction consumption and optimistic concurrency. Run npm run test:web for desktop and phone account, GitHub and workspace interactions. A live acceptance check must also sign in through NetGarage, connect a permitted GitHub repository, open its source, sign out and verify that the previous session no longer authorizes requests.

### Production acceptance

Verified in Safari at the custom domain. NetGarage sign-in, GitHub connection, the real CodeMap repository graph, indexed source retrieval, logout and denied source retrieval after logout all passed. Signing in again restored the existing GitHub connection and repository dashboard. Vercel rewrite parameters use route rather than path to avoid overriding file-path queries.

### Persistent agent setup

New account-backed connections have no scheduled expiry and survive browser logout and deployments. Supabase stores credential hashes and grant metadata. The existing encrypted GitHub account connection supplies automatically refreshed authorization, and repository permissions are checked for each agent request. Revocation persists across deployments. Disconnecting GitHub pauses connections until the same GitHub identity is reconnected. GitHub revocation or expiration of its refresh authorization can still require reconnecting GitHub. The agent's saved configuration can be retained.

The connection dialog provides a setup prompt containing the endpoint and one-time credential. Paste it only into a trusted agent. The prompt asks the client to use supported MCP configuration, keep credentials outside the repository and verify with a read-only tool call. Clients that cannot edit their MCP configuration provide manual steps. Existing session-bound connections expose Make persistent while their records remain available. Local account-backed deployments persist grants in the protected state directory too.

Persistent-connection rollout validation passed 34 backend tests and 31 desktop/phone browser tests. The targeted desktop/phone clipboard checks also passed, verifying that the copied prompt contains the endpoint and credential and that revocation clears them from the dialog. Coverage includes nine-hour browser expiry, automatic GitHub renewal, fresh server instances, account isolation, legacy credential upgrades, reconnect recovery and persistent manual revocation. The production UI is deployed. Creating a live verification credential and extending an existing credential through the browser remain gated on the owner's action-time approval.


### Sign-in and repository persistence

CodeMap browser sessions still expire after eight hours. Expiry requires signing into CodeMap again; it does not remove the GitHub connection, enrolled repositories, or persisted snapshots. The file viewer distinguishes an expired CodeMap sign-in from GitHub reconnection and repository permission loss. Concurrent functions wait for token rotation instead of forcing a reconnect, and transient OAuth errors do not mark a saved connection revoked. No periodic GitHub keep-alive or paid scheduler is required for active-use refresh.

Apply the audit migration after creating the records table. Follow [the operations guide](operations.md) for recovery, dedicated deployments, logging and releases.
