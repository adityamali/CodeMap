# CodeMap account authentication

CodeMap is an in-house NetGarage application. Its primary account action is **Sign in**, with a small **Powered by NetGarage** note. Password entry and consent happen at the central provider. A successful login creates or retrieves a persistent CodeMap account with its own ID. **Connect GitHub** attaches an optional GitHub connection to that account. Users can have a CodeMap account without connecting GitHub.

## Registration values

Register a separate confidential web client for each environment through the verified provider operator at [NetGarage applications](https://auth.netgarage.in/applications). Reuse an existing correct registration if one already exists.

| Setting | Production | Local development |
| --- | --- | --- |
| Application name | CodeMap | CodeMap development |
| Origin | `https://codemap.netgarage.in` | Active HTTPS origin in the ignored local configuration |
| Exact redirect URI | `https://codemap.netgarage.in/auth/callback` | Exact `netgarageCallback` in `.codemap/development-state/tunnel.json` |
| Application type | `web` | `web` |
| Grant | `authorization_code` | `authorization_code` |
| Response | `code` | `code` |
| Client authentication | `client_secret_basic` | `client_secret_basic` |
| Scopes | `openid profile email` | `openid profile email` |
| PKCE | S256 | S256 |

The live provider rejects HTTP loopback callbacks for confidential web clients. Development therefore uses an explicitly approved temporary Cloudflare HTTPS tunnel to CodeMap on `127.0.0.1:8081`. Register the actual HTTPS callback from the local tunnel metadata, not a placeholder or localhost URL. A LAN address is a different origin. Phone authentication uses the same registered HTTPS origin. For repeated development, prefer a stable registered HTTPS staging hostname rather than widening callback matching.

Issuer is `https://auth.netgarage.in/api/oidc`. Discovery is performed using that issuer, not an arbitrary discovery-document URL. Live discovery confirmed the code flow, PKCE, client authentication and RS256 ID-token signing during implementation.

Store the one-time client secret directly in the chosen server secret store. Never send it in chat, put it in source control or expose it through browser-prefixed variables. `.env.netgarage.example` contains safe production field names and intentionally blank credentials. A local `.env.netgarage.local` is ignored by Git.

## Server configuration

Set these alongside the existing workspace, state directory and GitHub App settings

```dotenv
CODEMAP_PUBLIC_ORIGIN=https://codemap.netgarage.in
CODEMAP_REQUIRE_AUTH=1
NETGARAGE_AUTH_ISSUER=https://auth.netgarage.in/api/oidc
NETGARAGE_AUTH_CLIENT_ID=<registered production client ID>
NETGARAGE_AUTH_CLIENT_SECRET=<server-held production client secret>
CODEMAP_CONNECTIONS_KEY=<stable server-held 32-byte random key, encoded as 64 hex characters>
```

For local development use the separate development client and the active HTTPS tunnel origin in `CODEMAP_PUBLIC_ORIGIN`. The server continues to listen only on `127.0.0.1:8081`. Node 24 can load the ignored environment file using `node --env-file=.env.netgarage.local dist/cloud.js`. The file also supplies the existing workspace/state and GitHub configuration.

With `.env.netgarage.local` configured and its tunnel still running, run `npm run cloud:build` followed by `npm run cloud:dev`. GitHub authorization uses the separate HTTPS `githubCallback` in the local tunnel metadata. Installation setup returns to the same HTTPS origin at `/github/ui/installed`. The existing development GitHub App retains its old callback and has the tunnel callback added. Its previous installation redirect is saved in `.codemap/development-state/github-install-redirect-before.json` for restoration after this temporary test.

The tunnel binary is in the ignored `.codemap/tools` directory. A quick tunnel stops when its process exits and gets a new hostname when recreated. A new hostname requires updating both provider registrations and `CODEMAP_PUBLIC_ORIGIN` before authentication can work. Use the HTTPS URL for sign-in, including from a phone. Do not assume a saved localhost bookmark or a restarted quick tunnel has the registered origin.

When account authentication is configured, the workspace HTML and JavaScript/CSS require a valid CodeMap session. Anonymous page requests go to /auth/login, which offers sign-in and account creation through NetGarage. Anonymous app asset requests return 401. Authorized assets use private, no-store caching. Vercel serves all routes through the API with an empty public directory, so static file hosting cannot bypass this check. Public health checks and authentication callbacks remain available. Explicit MCP/API credentials retain repository authorization.

`CODEMAP_REQUIRE_AUTH=1` makes missing authentication configuration a startup error. Any partial NetGarage credential configuration also fails startup. With no NetGarage variables and no requirement flag, the existing operator-token and GitHub-only deployment behavior remains available for compatibility. Set the requirement flag on CodeMap's in-house production deployment.

Endpoints

| Endpoint | Method | Behavior |
| --- | --- | --- |
| `/auth/sign-in` | GET | Creates browser-bound state, nonce and PKCE transaction, then redirects |
| `/auth/callback` | GET | Consumes the transaction once, validates through `openid-client`, creates a fresh application session |
| `/auth/session` | GET | Returns safe current-user profile fields, never credentials or provider tokens |
| `/auth/sign-out` | POST | Requires the exact application Origin, invalidates the local session and pending browser transaction |

Production cookies are host-only, HttpOnly, Secure and SameSite=Lax, with `__Host-` names. The origin comes from configuration, not forwarded headers. Login transactions expire after ten minutes. Application sessions last eight hours. Hosted sessions are stored in Supabase and survive web-process restarts. Local sessions remain in memory. Agent connections are independent of those browser sessions. CodeMap accounts and their GitHub connections persist across restarts. Hosted account, session and agent grant records use the shared Supabase store.

The client exchanges the code server-side with `client_secret_basic`, then validates issuer, audience, nonce, expiry and ID-token signature. Non-repudiation signature checks are explicitly enabled. UserInfo uses the validated token subject as its expected subject. Provider access/ID tokens are used only during the callback and are not retained in browser storage, URLs or application sessions. The provider access token's short lifetime is not extended into an eight-hour UserInfo credential.

## Access and account isolation

Identity is the validated `(issuer, sub)` pair. Name and email are profile data. An unverified email remains marked unverified, and no application role, repository access or account linking is inferred from email/domain.

A NetGarage login does not enroll a repository or grant access to it. Existing GitHub repository permission checks, administrator checks and operator workspace tokens remain authoritative. Explicit non-browser API/MCP credentials keep their existing authorization model.

When account login is enabled, GitHub setup requires an application session. The OAuth transaction binds to its initiating session, while the resulting connection belongs to the persistent CodeMap account. A GitHub callback started in one session cannot finish in another. GitHub identity is recorded using its numeric user ID with login as display metadata. GitHub never creates, merges or replaces a CodeMap account.

Signing out invalidates browser access and keeps the account's GitHub connection and persistent agent connections. Signing back into the same CodeMap account restores that connection without another GitHub consent flow while its credentials remain usable. A different CodeMap account cannot access the first account's connection, even if profile emails match. Explicit **Disconnect GitHub** deletes the connection while leaving the user signed in to CodeMap. Revoked or expired GitHub authorization shows **Reconnect GitHub**, with the account identity retained.

Local account records are in `<CODEMAP_STATE_DIR>/.codemap/accounts`. GitHub access and refresh tokens are encrypted using Node's AES-256-GCM implementation, random per-write IVs and account-ID associated data. `CODEMAP_CONNECTIONS_KEY` is required for NetGarage-backed GitHub connections and is never sent to the browser. Keep this key in the hosting secret store, back it up separately from account records and preserve it across releases. Missing or incorrect keys prevent reading stored connections. Hosted deployments use Supabase records and support the rotation procedure in operations.md.

Expiring GitHub user tokens are refreshed server-side when a valid application session needs access. Concurrent refresh requests coalesce. Refresh results cannot restore a connection that was disconnected while the request was in flight. Refresh tokens, when issued, remain encrypted alongside access tokens. Expired/revoked refresh authorization requires explicit GitHub reconnection. Core repository permission and administrator checks continue to apply after refresh. GitHub-only deployments retain their existing session behavior.

Local application sign-out performs a full-page navigation to discard source and operator tokens held by that browser tab. A same-origin BroadcastChannel message and a storage event notify other open CodeMap tabs to return to the signed-out dashboard too. These messages carry only a logout signal, never account data or credentials. Suspended tabs and browsers that restrict both communication mechanisms may retain already-rendered content until resumed or navigated; subsequent cookie-authorized requests fail after session invalidation.

Account-backed agent credentials are independent of browser sessions and have no scheduled expiry. They are bound to one CodeMap account, GitHub numeric user ID and repository. They survive logout and deployments, refresh GitHub access on use and retain current repository permission checks. Disconnecting GitHub pauses access. Reconnecting the same GitHub account restores it. Manual revocation is persistent and cannot be undone by renewing a revoked connection. Legacy session-bound connections can be made persistent by their signed-in owner without changing the copied credential. Operator/MCP bearer credentials are independent credentials and are not revoked by account logout. Do not treat local logout as immediate central/global logout. Provider account revocation can take until the independent application session expires unless stronger revalidation is added.

## Verification and remaining activation

Tests use a simulated HTTPS provider and real signed test ID tokens through the maintained client library. They cover success, browser binding, state replay, PKCE, session rotation, invalid signatures/issuer/audience/nonce/expiry, mismatched UserInfo subjects, failed exchanges, expired transactions, unsafe return destinations, host/method/origin checks, logout and cross-account GitHub/grant isolation. Browser tests cover the in-house Sign in label, separate GitHub connection, profile and sign-out on desktop and mobile.

### Live development acceptance check

Verified with the registered development client and real GitHub App through the approved HTTPS tunnel in Chrome, at desktop size and a 390 × 844 mobile viewport with touch emulation:

- CodeMap sign-in redirects to NetGarage; the existing provider session and real consent return to a separate CodeMap account.
- Connecting GitHub returns successfully, lists authorized repositories, and opens the actual CodeMap repository, with its 18 indexed files and 9 static imports.
- Mobile repository selection, Map, Files, and Code views work with real source, without document-level horizontal overflow.
- Disconnecting GitHub retains the CodeMap login; connecting it again works.
- Signing out clears both open CodeMap tabs. Signing back in restores the same account and its persistent GitHub connection without requiring GitHub authorization again.

The entry flow now explains its three steps, uses the appropriate primary action at each stage, and preserves requested repository/file links through account login. Automated coverage includes interrupted sign-out recovery, deep-link handoff, and cross-tab logout on desktop and mobile. The final run passed 28 browser tests, 29 cloud/backend tests, lint, and the cloud build.

Evidence is stored locally in ignored `.codemap/ux-evidence/`. This check used an existing real user's SSO session. Fresh-user password/MFA entry, physical iOS/Android devices, Safari, and production hosting remain separate acceptance checks.

The development NetGarage client has been registered through the verified operator session, and its one-time credentials were saved directly into `.env.netgarage.local` with owner-only permissions. The existing development GitHub App credentials were recovered and verified against GitHub. Its HTTPS authorization and installation redirects have been configured for the approved tunnel. The live operator allowlist already included the user's verified account, so no operator-permission change or provider redeployment was necessary.

Production is configured at `https://codemap.netgarage.in` on Vercel Hobby, with a separate Supabase Free project for shared authentication and account records. A separate NetGarage production client has been registered with the exact `/auth/callback` route, and its credentials are stored as production Secret values in Vercel. Domain ownership and DNS have been verified, and Vercel has issued the domain certificate. See [the hosted deployment notes](vercel-supabase.md) for the architecture and remaining filesystem persistence limitations.

The hosted account session endpoint returns an enabled, signed-out state. Live Supabase checks verified identity consistency across account-store instances, encrypted connection retrieval, shared disconnects, atomic OAuth transaction consumption and concurrent record updates. The migrated code passed 32 backend tests and 31 desktop/phone browser tests.

Live production acceptance passed in Safari at https://codemap.netgarage.in. The user approved CodeMap production's account/profile/email consent. Sign-in returned to the CodeMap dashboard as the existing NetGarage account. GitHub authorization returned to the production callback and listed permitted repositories. Connecting adityamali/CodeMap persisted across reloads, indexed 18 files with 9 import links, and returned the real src/extension.ts source and its symbols. Signing out returned the UI to the welcome screen, and reloading the same protected source URL returned Invalid workspace credentials. Signing in again restored the account and its existing GitHub connection without repeating GitHub authorization, and the connected repository dashboard returned.

The existing GitHub App retains both development callback URLs and adds https://codemap.netgarage.in/github/ui/callback. Its installation setup URL now targets https://codemap.netgarage.in/github/ui/installed. Repository permissions were unchanged. A deployment-only bug found during acceptance was fixed by renaming Vercel rewrite parameters from path to route, preserving the source endpoint's path query parameter.

Implementation follows the [NetGarage skill](/Users/adityamali/.agents/skills/netgarage-auth/SKILL.md) and the maintained client's [code-grant checks](https://github.com/panva/openid-client/blob/main/docs/interfaces/AuthorizationCodeGrantChecks.md) and [signature-validation configuration](https://github.com/panva/openid-client/blob/main/docs/functions/enableNonRepudiationChecks.md).

### NetGarage consent

The hosted consent screen belongs to the provider. “Unverified” is the client registration verification status. Identity scopes request an account identifier, profile and email. Provider operators manage verified application status. First-party classification may enable additional organization policy, so treat it as a separate provider configuration change.

### CodeMap trusted identity-only production setup

CodeMap production was verified on 2026-12-28 as a trusted identity-only NetGarage client. It skips consent for the existing openid, profile and email scopes while preserving individual account sign-ups and the exact https://codemap.netgarage.in/auth/callback callback. GitHub repository permissions remain independently enforced.

The provider support and activation scripts live in the Auth repository on branch codex/trusted-identity-only. The deployed provider code revision is 601fff9. See [the Auth preservation guide](https://github.com/Netgarage-Technologies/Auth/blob/codex/trusted-identity-only/docs/codemap-trust.md). Future Auth releases and restored databases must retain the identity_only schema and policy, plus CodeMap's existing registration. The provider's grant constraints enforce the identity-only scope boundary. A fresh Safari sign-in returned directly to the authenticated CodeMap dashboard, and anonymous requests still redirect to CodeMap's sign-in gate.
