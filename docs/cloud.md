# CodeMap cloud service

CodeMap account login uses [NetGarage authentication](netgarage-auth.md). GitHub remains a separate repository connection.

For service ownership, scorecards, templates, workflow runners and Stripe setup, see [Pilot platform features](pilot-features.md).

CodeMap builds a shared graph for people and coding agents from GitHub repositories or project checkouts you mount on the host. It indexes JavaScript, HTML/CSS, SQL, Python, TypeScript, Java, Bash/Shell, C#, C++, PowerShell, C, PHP, Go, Rust, and Kotlin, plus JSX/TSX, Vue, Svelte, Astro, Blade, Razor, and Markdown/MDX. See [language and framework coverage](agent-context.md#supported-languages) for static-analysis limits.

## Explore a workspace in your browser

1. Choose **Connect repository** in the sidebar or **Connect** on a phone, then **Sign in with GitHub**.
2. If the repository is missing, choose **Configure organizations and repositories on GitHub**. GitHub lets you install CodeMap separately for each personal account or organization, then choose **All repositories** or **Only select repositories** for that owner. Organization owners may need to approve the installation.
3. Return to CodeMap, choose the account or organization in the picker, then select a repository. CodeMap lists only repositories GitHub has granted to that installation, opens the dependency graph after the first index, and keeps it synced with the default branch.

### Personal and team workspaces

On a NetGarage-enabled personal deployment, each account connects its own repositories. Two accounts linking the same GitHub identity have independent repository lists, indexes, Agent Memory, and agent connections. A GitHub organization repository connected to a personal account remains private to that CodeMap account.

A dedicated organization deployment shares repositories that an administrator connects with the teams authorized for that GitHub App installation in its organization directory. Members still need GitHub repository access. Billing team membership alone grants no workspace access.

Existing personal-deployment workspaces created before account isolation have no recorded owner. Their data stays in storage while their old links and agent credentials stop working. Reconnect each repository in its intended account and create new agent connections. An operator must review ownership and the intended audience before exporting or restoring old notes.

Use the file tree, syntax-highlighted source tabs, and change-impact reports to explore the graph. Use **Trace imports** to find the shortest import path from the selected file to another indexed file. You can bookmark the workspace address or use **Reopen last workspace** on the same browser. Opening a workspace link requires GitHub read access and access to the associated CodeMap account or team workspace. Deployments with operator-provisioned workspaces also offer **Use workspace credentials**.

Use **Index coverage** in Files to review unsupported source filenames, oversized files and unresolved imports. The unsupported count includes non-source formats. Ignored files and symlinks are excluded. A workspace keeps one index revision across views. When the index changes, reload from the banner to replace the graph, tabs and filters together.

Dashboard, account pages, selected graphs and files support browser navigation. Links contain file paths and workspace identifiers. Manual access tokens are never included, so a manual workspace needs reconnection after a reload.

### Sidebar

Use the panel icon beside CodeMap to collapse the sidebar. On phones, the menu at the upper left opens a sheet. Use the bottom tabs for **Map**, **Files**, **Code**, and **Projects**. **Workspace** returns from a sidebar page with the selected file and tabs intact. **Recent files** keeps up to 30 entries for the current project in memory and clears when switching projects. **Agent connections** opens the MCP controls for accessible repositories. **Shortcuts** lists file tree, search, and inspector keys.

In Network, select a file to see how many files use it and how many it imports. Choose **View code** to open its source or **Trace imports** and pick a destination. Find prioritizes exact paths and filenames. Press Enter again to cycle through matches. Clear the graph filters with the × button.

On desktop, drag either divider to resize the file explorer or inspector. The browser remembers the widths. Double-click a divider to restore its default, or use the arrow keys when the divider has focus. The phone layout uses full-screen Map, Files, and Code views. Switching to Projects preserves the current map and open code tabs.

### Workspace views

- **Network** displays every indexed file, including isolated files. Arrows point from importing files to their resolved dependencies. Larger nodes have more direct neighbors. Sage marks the selected file and its outgoing imports. Solid lines show imports and dashed lines show files importing the selection. Scroll to zoom, drag the background to pan, and drag a node to reposition it. Click a file to open its code. Click the zoom percentage to fit the graph again. Find centers a path and opens its code. Repeat Enter to cycle matches. Folder and language filters show only connections between visible files. On phones, choose a view from the map selector. The search icon opens a search and filter sheet, and **Show on map** applies the query. The map tools menu contains Browse files and Help. The selected-file menu contains Trace imports and file actions. Counts describe the visible graph; connections outside the filters are hidden. Browse files provides a searchable list with relationship counts. Use the search result arrows to move between matching paths. Pinch or use the zoom buttons to change scale. Help explains graph directions and the available controls. The Imports tab lists neighbors for keyboard navigation. Graphs over 1,000 nodes or 5,000 edges start on a grid to avoid running the force solver. Changing a filter resets positions.
- **Dependencies** follows imports in both directions around the selected file. The **Code**, **Symbols**, **Imports**, and **Details** tabs share that selection. Select a symbol to open its source. Change-impact checks for supported files are in **Details**.
- **Folder map** sizes each tile by indexed file count. Choose a folder to drill down, a breadcrumb to go back, or a file to open its dependencies. Large directories show up to 100 entries per page with relative areas within the page.
- **Languages** groups indexed files by language. Select a language in the list to filter the file explorer.
- **Dashboard** lists connected repositories with name and sync filters, reindexing, and agent access controls.
- **Settings** saves the default graph, editor font size, line numbers, and graph grid in browser storage. **Profile** saves a display name locally and links to account access. **Usage** shows current-tab activity and the open project's index counts. Reloading resets activity.

## Enable GitHub sign-in

Register a GitHub App with **Contents: Read-only** repository permission. Generate a private key and a client secret under the app settings. To allow customers outside the app owner's account to install it, select **Any account**. Leave **Request user authorization (OAuth) during installation** unchecked so GitHub uses the setup URL after installation. Enable **Redirect on update** to return users to CodeMap after repository access changes. CodeMap polls GitHub, so webhooks can stay inactive. [GitHub App registration](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), [GitHub setup URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url)

For a CodeMap deployment at `https://codemap.example.com`, register these URLs in the app settings.

| GitHub App setting | Value |
| --- | --- |
| Callback URL | `https://codemap.example.com/github/ui/callback` |
| Setup URL | `https://codemap.example.com/github/ui/installed` |

Set these values on the CodeMap server.

| Setting | Value |
| --- | --- |
| `CODEMAP_GITHUB_APP_ID` | Numeric App ID from the GitHub App's settings. |
| `CODEMAP_GITHUB_APP_PRIVATE_KEY` | The contents of the App's RSA private key in PEM format. |
| `CODEMAP_GITHUB_CLIENT_ID` | Client ID from the GitHub App's settings, used for GitHub user sign-in. |
| `CODEMAP_GITHUB_CLIENT_SECRET` | Client secret from the GitHub App's settings. |
| `CODEMAP_GITHUB_APP_SLUG` | The name after `github.com/apps/` in your app's URL. |
| `CODEMAP_PUBLIC_ORIGIN` | The CodeMap origin, such as `https://codemap.example.com`. The proxy must forward the original `Host` header. For local development you can use an HTTP loopback origin and the corresponding callback and setup URLs. |
| `CODEMAP_GITHUB_SELF_SERVICE` | Set to `1` to allow GitHub users to enroll repositories they can read. |

With self-service enabled, you can start CodeMap without predefined workspaces. Use your deployment's secret store for the client secret and private key. Browser sessions last up to eight hours and end when the server restarts. Connected repositories persist in the state volume and remain available when users sign in again. CodeMap checks that the signed-in user has read access to the installed repository.

### Manage shared access

An administrator can **Disconnect** a self-service workspace from the Dashboard. This removes the workspace for all readers, cancels pending work and deletes local checkouts, indexes, receipts and shared memory. Active readers or a running sync must finish first. Interrupted cleanup resumes when the single service instance restarts. Removing the GitHub installation alone stops access but preserves enrollment and shared history. Disconnect before uninstalling if local data should be removed. Operator-provisioned workspaces remain managed through server configuration.

Choose **Connect agent** to issue a named, read-only connection. A GitHub repository admin can explicitly enable shared memory changes. CodeMap checks admin rights again for write-enabled connections and records the signed-in login separately from the agent label. Device-flow access to self-service projects is read-only for memory. Preconfigured workspace tokens retain full access. Use **Check workspace access** for index availability and the connection's last-use time to confirm authentication. Account-backed agent connections survive browser logout and deployments. GitHub access renews on use. Revoke ends the selected connection. Existing session connections can be made persistent in the connection dialog. Copy setup prompt provides the endpoint, credential and verification instructions for agents that can configure MCP. Loopback endpoints are for local clients.

### Connect a coding agent to an enrolled repository

Enable **Device Flow** in the GitHub App settings if you need the terminal connector for an MCP client. After installing the app, run the connector with the numerical installation ID and a new local token file. Follow the GitHub device sign-in prompt.

```sh
npm run cloud:build
mkdir -p .codemap
npm run cloud:connect -- https://your-codemap-host 12345 owner/repo .codemap/github-token
```

The connector prints the workspace's MCP endpoint and writes the GitHub user access token to the chosen file with owner-only permissions. Keep it outside committed source. Point the MCP client at that endpoint and pass the token as a bearer credential. Run the connector with a new token file after GitHub sign-in expires. People with read access to the same installed repository get the same workspace and shared memory. [GitHub device sign-in](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)

### Configure a workspace as an operator

You can also provision a workspace through `CODEMAP_WORKSPACES` and distribute a project token directly.

```json
[
  {
    "id": "example",
    "token": "REPLACE_WITH_64_LOWERCASE_HEX_CHARACTERS",
    "github": {
      "installationId": 12345,
      "repositoryId": 67890,
      "repository": "owner/repo"
    }
  }
]
```

Use the numerical installation ID from the app's installation URL and the repository ID from GitHub's repository metadata. Generate each workspace token with `openssl rand -hex 32`. Run the service with a writable persistent state directory. GitHub-managed repositories need no source mount. GitHub installation tokens are short-lived and scoped to a single repository. [GitHub installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

CodeMap checks the default branch on startup and polls again 60 seconds after each pass. A new commit becomes available once CodeMap has downloaded and indexed it. Agents continue to see the previous successful revision during an update or transient GitHub failure. When GitHub explicitly denies repository access, the service stops serving its source. The authenticated status endpoint shows the sync state and current commit.

```sh
curl -fsS -H "Authorization: Bearer $CODEMAP_TOKEN" http://127.0.0.1:8080/workspaces/example/status
```

## Run with Docker

From the CodeMap repository, build the image and mount the project you want to index. The example exposes the service on localhost and persists state in a named volume.

```sh
docker build -t codemap-cloud .

PROJECT_ROOT=/absolute/path/to/project
export CODEMAP_TOKEN="$(openssl rand -hex 32)"
export CODEMAP_WORKSPACES="[{\"id\":\"example\",\"root\":\"/projects/example\",\"token\":\"$CODEMAP_TOKEN\"}]"

docker run --rm --name codemap-cloud \
  -p 127.0.0.1:8080:8080 \
  --env CODEMAP_WORKSPACES \
  --mount "type=bind,source=$PROJECT_ROOT,target=/projects/example,readonly" \
  --mount type=volume,source=codemap-state,target=/var/lib/codemap \
  codemap-cloud
```

The project must be readable by the container's `node` user. The state volume needs a writable filesystem that supports hard links. To confirm the server started, run `curl -fsS http://127.0.0.1:8080/healthz` from another terminal.

## Connect an agent

Register the workspace URL with a Streamable HTTP MCP client. Set its `Authorization` header to `Bearer` followed by the workspace token. For Codex, run this in a shell with `CODEMAP_TOKEN` exported. A Codex process started elsewhere needs the same variable in its own environment.

```sh
codex mcp add codemap-cloud \
  --url http://127.0.0.1:8080/workspaces/example/mcp \
  --bearer-token-env-var CODEMAP_TOKEN
```

In a new session, ask CodeMap to find a symbol or trace an import chain. Use `codemap_graph` with an exact file path to follow imports and dependents up to three hops. Each edge cites the importing file and line. Context, source, session, and memory tools stay available at the same endpoint. CodeMap session IDs and receipt IDs survive a client reconnect or server restart when the same state volume is mounted. Session IDs expire after 24 hours.

For a pre-edit check, pass `{"impact":{"path":"src/auth.ts","symbol":"Auth.verify"}}` to `codemap_context`. It returns resolved callers, test paths, and stale handoffs with source citations. See the [change-impact guide](agent-context.md#change-impact).

## Run on a cloud host

Deploy one instance of the image behind an HTTPS proxy or a private network ingress. Route traffic to the service port, forward the `Authorization` header, and use `GET /readyz` for routing and `GET /healthz` for liveness. Mount the state volume at `/var/lib/codemap`. GitHub-managed workspaces import their own snapshots. If you configure a local checkout, mount it read-only and update it through your deployment workflow. Use the HTTPS workspace URL in the client.

| Setting | Value |
| --- | --- |
| `CODEMAP_WORKSPACES` | JSON array with an `id`, `token`, and either a `github` configuration or a local `root`. IDs and 64-character lowercase hex tokens must be unique. Local roots are absolute paths and must be separate from each other and the state directory. |
| `CODEMAP_STATE_DIR` | Absolute path to an existing writable directory. The image defaults to `/var/lib/codemap`. |
| `CODEMAP_HOST` | Address to listen on. Defaults to `127.0.0.1` in Node and `0.0.0.0` in Docker. |
| `PORT` | HTTP listening port. Defaults to `8080`. |

Use your host's secret store for `CODEMAP_WORKSPACES`. Each token grants access to the workspace's indexed source and shared memory tools. Rotate a token by replacing its value and restarting the service. If you decommission a workspace, keep its ID reserved until its saved state has been removed or archived. `.codemapignore` rules still apply. Back up the state volume if you want to retain shared findings and receipts, and monitor its size because completed sessions and memory revisions remain on disk.

This beta uses GitHub repository permissions for self-service access and workspace tokens for operator-configured projects. Deployments run a single service instance with persistent storage.

To run without Docker, use Node.js 24 and run `npm ci`, `npm run cloud:build`, and `npm run cloud:start` with the settings above.

## Release and recovery

Build an immutable image from the candidate commit. Run the following before promoting that same image.

```sh
npm ci
npm run lint
npm run package
npm run test:context
npm run test:cloud
npx playwright install chromium
npm run test:web
docker build -t codemap:local-check .
bash tests/container.sh codemap:local-check
```

The container check uses a generated token, a temporary read-only source directory and two disposable volumes. It verifies access checks, eight simultaneous network reads over ten rounds before and after recovery, and retrieval of a saved MCP finding after an offline archive restore. It does not measure sustained production capacity.

### Routing and alerts

- Use `GET /healthz` for process liveness. Use `GET /readyz` for traffic routing. A 503 means a configured source or state directory failed an access check, or a required GitHub workspace lacks a revision. Investigate mounts and GitHub sync before routing traffic.
- A 200 with `degraded` means the service can still serve its required workspaces but a sync failed or an enrolled repository has no revision. Alert on persistent degradation and check the authenticated workspace status. A disconnected self-service repository should not interrupt other users.
- The probe checks filesystem permissions and sync status. Monitor free space, 5xx responses, sync age and request latency separately. Check authenticated map reads for critical workspaces. Avoid logging credentials, query strings and source bodies.
- In staging, exercise sign-in, private repository enrollment, access removal and agent revocation against the intended GitHub App. Measure latency and busy responses with representative repositories at expected peak traffic.

### Offline backup and rollback

Drain traffic and stop the single writer. Record the running image digest and configuration version. Archive the state volume with file ownership and permissions intact, encrypt the archive and store it separately from the host. Back up mounted source independently. Restrict archive access because it can contain private source and shared findings.

Restore into a **new** volume. Start the matching image with the same workspace IDs and mounted checkouts. Verify readiness, a real authenticated source read and a known saved finding before switching traffic. Keep the previous volume intact until verification passes. If an upgrade fails, stop the candidate and switch back to the previous image and matching pre-upgrade volume. Reconcile any writes made after the snapshot before reopening traffic. Sessions and browser agent grants need to be renewed after restart.
