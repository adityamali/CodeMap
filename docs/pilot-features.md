# Pilot platform features

Open a workspace and choose **Service catalog**, or **Services and setup** beneath the file tree. On mobile, Service catalog is in the navigation drawer. Catalog, Scorecards, Templates, Workflows and Billing share one workspace context.

## First session

1. Connect a GitHub repository or an operator-configured workspace. The connection flow shows indexing progress and errors.
2. Add a component, which can be a service, library or application, including one of several in a monorepo. Set its source folder, owner, indexed documentation path and lifecycle. An empty folder means the repository root.
3. Review the scorecard. Checks cover owner, documentation, indexed source and metadata verification at the current index revision. They do not certify operational readiness.
4. Choose **Explore change impact** for JavaScript/TypeScript, or **Set up agent** for MCP. A successful `codemap_context` retrieval records the first verified request. Return to Agent connections to inspect that status. Copying a URL or listing tools does not count.
5. Use Templates to preview and download service metadata, README or a runbook. Download individual files or a JSON filename-to-content bundle. Commit generated files through the usual review process, then register the component.

Metadata survives restarts and synchronization. A source revision change makes verification fail until an administrator reviews and saves the component. Folder suggestions are unverified. Unresolved relative imports, Node built-ins and unclassified bare imports are shown separately. Packages and aliases remain unclassified rather than being incorrectly asserted to be external dependencies. Static imports do not establish runtime service dependencies.

## Permissions and storage

Existing repository authorization applies to every new endpoint. Readers can inspect catalog, scorecards and job evidence. GitHub repository administrators can change components, render templates, create/execute jobs and manage billing. Operator-configured workspace tokens administer their own workspace. MCP-only grants cannot access platform endpoints.

Hosted platform state uses shared records and optimistic concurrency. On local installations platform state is in `<workspace-state-root>/.codemap/pilot/state.json`. Atomic replacement and a process-local queue serialize updates in the supported single-instance deployment. Form writes include a workspace sequence to reject stale concurrent edits. Bounded administration history records the browser login where available, or an operator/token role. It is not an immutable enterprise audit log.

Limits are 200 components, 100 retained jobs and 200 recent administration events. Preview and result storage are bounded. Archive finished jobs to free space. Include platform state in workspace backups. Supported workspace disconnect removes it with the rest of that workspace's state. Disconnect is blocked while a workflow is running or a billing connection remains. Runner worktrees require separate operator cleanup.

## Fleet changes and agent orchestration

**New fleet change** performs literal find/replace across selected components in the current workspace. It creates a revision-bound draft with exact before/after contents and occurrence counts. It rejects empty changes and previews above 100 files or approximately 300 KB. Drafting does not edit connected source.

**New agent job** creates one instructed task per selected component. Review tasks and approve execution separately. Each task receives an isolated Git worktree from the reference runner. The reference runner mounts only the approved component into a disposable network-disabled container. The container has a read-only root, no Linux capabilities, and limited memory, CPU and processes.

Export plans as JSON or execute through a configured HTTPS runner. Source changes invalidate approval. Job IDs prevent duplicate execution. Ambiguous delivery becomes interrupted and is not retried automatically. Running jobs refresh in the visible workflow view and can be refreshed manually. Persisted runner status survives web-server restarts.

Initial scope is a component fleet within one repository. Organization-wide multi-repository campaigns, automatic pull requests, deployment, model routing, task dependency graphs and live terminal streaming are not included. Agent task groups execute sequentially. The reference runner permits two independent jobs concurrently. Retained worktrees require operator maintenance.

### Reference runner setup

Build with `npm run cloud:build`. Run `node dist/cloud-runner.js` as a separate service under a dedicated operating-system account. It requires Git and committed, synchronized repository clones. Keep state outside repository roots.

| Runner variable | Purpose |
| --- | --- |
| `CODEMAP_RUNNER_TOKEN` | Dedicated secret, at least 32 characters, shared with the web service |
| `CODEMAP_RUNNER_ROOTS` | JSON map from allowed workspace IDs to absolute clone paths |
| `CODEMAP_RUNNER_STATE_DIR` | Absolute persistent directory for receipts and worktrees |
| `CODEMAP_RUNNER_PORT` | Loopback port, defaults to 8091 |
| `CODEMAP_AGENT_COMMAND` | Optional JSON command array inside the container |
| `CODEMAP_AGENT_IMAGE` | Required for agent commands. Preload a reviewed Docker image pinned by @sha256 digest. Host environment variables are never passed to the container. |

The adapter receives JSON on standard input containing task, component, root, revision and instructions. Its working directory is /workspace, mounted from the approved component. Use a dedicated non-root Unix worker with Docker and host disk quotas. Exit zero means completion. Bounded output becomes the job result. Choose an adapter that reports failures and meaningful test evidence. Configuring or opening CodeMap does not invoke a model.

Put an HTTPS reverse proxy before the runner's loopback `/jobs` endpoint. Configure the web service with

```text
CODEMAP_RUNNER_URL=https://runner.example.com/jobs
CODEMAP_RUNNER_TOKEN=<same dedicated runner secret>
```

The authenticated protocol accepts `POST /jobs` with `{workspace, job}` and returns `{status, output}`. `GET /jobs/<job-id>` returns persisted status. The runner validates that its index and the committed worktree match the approved revision. Fleet changes validate original contents and reject symlinks. A restarted runner marks unfinished jobs interrupted. Inspect worktrees before submitting replacement jobs. Clean up retained worktrees through Git maintenance.

The runner is a trusted executor, not a sandbox for hostile code. Run agents inside an appropriate sandbox/container and restrict their credentials. Instructions asking an agent not to push or deploy are not an authorization boundary. The built-in fleet executor does not push or deploy. Agent permissions come from the configured adapter and sandbox. Adapter timeout is ten minutes. External tools can have their own subprocess behavior.

## Billing setup and scope

Workspace-scoped Stripe subscription Checkout, customer portal access, existing-session reuse and explicit status reconciliation are implemented. CodeMap does not collect card details or configure a live price automatically. Core features remain available without a subscription. Organization billing, usage metering, tax setup, entitlement enforcement and webhook provisioning are not included.

Configure a recurring price and the customer portal in Stripe, initially in test mode. Set on the web service

```text
CODEMAP_STRIPE_SECRET_KEY=<Stripe secret key>
CODEMAP_STRIPE_PRICE_ID=<recurring price ID>
CODEMAP_PUBLIC_ORIGIN=https://codemap.example.com
```

An administrator chooses **Review subscription in Stripe**. Stripe displays the configured price, interval and terms. Existing nonterminal subscriptions open management rather than creating another subscription. Open Checkout sessions are reused. Stable idempotency keys are scoped to public origin and a persisted workspace billing identity. Recreating a deleted workspace creates a new identity. Keep the public origin stable.

After returning, choose **Refresh payment status**. The server fetches subscription state from Stripe. A return URL never marks a workspace paid. Status is a last-checked snapshot, not automatic webhook reconciliation. Operator-token users must reconnect after a full-page redirect because credentials are never saved in URLs or persistent browser storage. GitHub users return through their authenticated workspace route.

Before disconnecting, cancel any subscription in Stripe and choose **Release billing connection**. CodeMap verifies no nonterminal subscription remains and expires an open Checkout session before releasing the association. A subscription scheduled to cancel at period end remains open until that date. This prevents deleting the local account connection while recurring charges remain possible. Runner-data retention is separate.

Before live billing, test a real test-mode purchase, decline, cancellation and resubscription with the deployment's price, public URL and portal settings. Automated tests use a simulated provider and do not charge money.

API references are Stripe's [Checkout sessions](https://docs.stripe.com/api/checkout/sessions/create), [subscription listing](https://docs.stripe.com/api/subscriptions/list) and [customer portal sessions](https://docs.stripe.com/api/customer_portal/sessions/create).

## Verification

Backend tests cover persistence, freshness, import classification, stale edits, invalid paths, exact previews, stale approvals, unavailable billing, serialized Checkout reuse, provider-verified status and portal routing. A disposable Git repository and fake local agent adapter verify execution in real worktrees while preserving the original checkout. GitHub browser tests exercise reader denial and administrator access. MCP tests verify the context-request marker.

Desktop and mobile Chromium journeys cover connection, ownership, scorecards, template preview/download, fleet/agent drafts, disabled unconfigured execution, billing setup states and repaired local agent setup. Existing graph and mobile navigation regressions remain covered. Viewport tests do not substitute for physical-device testing or qualification of the operator's chosen coding agent.
