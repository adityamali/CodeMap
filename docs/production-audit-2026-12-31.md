# CodeMap production audit · 31 December 2026

AI-assisted engineering review of the web workspace, local import, hosted API, and recovery process. The comparison release is d04685a. The changes described here are local release candidates.

## Release decision

Verify the signed-in deployment against a real repository before rollout. The local test suite exercises mocked identity and GitHub providers. The ten private project notes are excluded from test fixtures and release artifacts.

## Findings and fixes

| Priority | Observation | Change and acceptance check |
| --- | --- | --- |
| High | Publishing ran the extractor again. A conversation added after review could appear in the shared workspace. | Read active, unedited, uncited imports from local memory. Check their content-derived IDs. Verify a newly arrived chat stays local and repeat submissions reuse the first record. |
| High | The memory browser inherited the map's pinned revision. A note could still look current after a refresh changed or excluded its source. | Evaluate visibility against the latest available snapshot. Offer a shortcut to a source only when the note is current and the displayed graph has the same revision. Existing tests cover stale citations and exclusion. |
| Medium | The CLI treated the expected response length as success even for remotely deleted or revised notes. | Check the status and revision of every returned item. Report saved and existing counts. A partially published batch can be retried. |
| Medium | Loading the app shell triggered a full hosted repository registry read for each static asset. | Restrict registry refreshes to workspace, GitHub and readiness requests. Preserve the account gate on protected assets. |
| Medium | Changes to the access checkbox during connection setup could make the setup prompt describe the wrong scope. | Snapshot the requested scope before sending the request and use it when rendering the prompt. |
| Medium | The memory dialog repeated one-line notes and gave no distinction between an empty workspace and a failed search. | Show each identical title and body once, label evidence status, count displayed results, focus search on open and link matching citations to the source inspector. |

## Architecture and operating limits

The local CLI, extension and MCP service share ContextService and Memory. Local records are immutable revisions with a tombstone for deletion. The hosted service uses workspace-scoped records and optimistic updates. Session receipts are separate from shared knowledge. The web client requests a page of notes through the authenticated workspace API and renders text as plain text.

The current memory search scans all active records. Unfiltered browsing now skips tokenization, but each hosted page still reads the workspace collection. Before onboarding large workspaces, measure response latency and database reads at realistic note counts, then move ordering and pagination to storage if needed. The graph benchmark measures graph interaction only.

Extraction selects visible passages with text rules. It can miss important conclusions and retain sensitive details. Review the saved set before publishing. A credential filter cannot establish that every passage is suitable for everyone with repository access. Imported notes have no source freshness guarantee.

## Verification boundaries

The recovery drill uses disposable PostgreSQL data and a temporary encryption key. It checks audit immutability, anonymous access denial, restored workflow records, credential exclusions, and rejection of a second restore over an occupied target. Production backup scheduling and restoration time require separate operator evidence.

Release acceptance should cover NetGarage login, GitHub repository selection, a source read, a memory search, a linked citation, agent revocation and sign-out. Use the deployed release header and readiness result to identify the tested build. Browser emulation covers layout and interaction in Chromium. Physical touch devices and assistive technology need separate checks.

## Workspace review

I reviewed the checkout fixture at 1360 × 820 and 390 × 820. On desktop the graph, file tree and source remain visible together. The previous explorer footer squeezed timestamp, revision, import counts and actions into a scrollable 120-pixel area. The revised footer keeps headline counts and actions visible and moves detailed diagnostics into Index coverage. On the phone layout, the selection bar and bottom navigation leave the map usable, and Agent memory opens as a bottom sheet. Dense clusters can still hide individual labels. Search and the accessible file browser provide other paths to those files.

A mobile sign-out assertion timed out during a concurrent production build. The page was navigating and the prior account label was still present. The revised client hides the private workspace immediately on confirmed logout, invalidates pending account requests and displays a signed-out message during navigation. The cause of the original timing delay was not isolated.

## Checks performed

- The context suite passed 45 tests and the cloud suite passed 81. ESLint, production packaging, the cloud build, and the isolated recovery drill completed. Webpack reported a dynamic TypeScript dependency and a missing ws module in the Vercel WebSocket dependency path.
- The packaged CLI published a synthetic saved note into an isolated workspace. A second chat added between import and publication stayed local. Repeating the publish returned the existing note, and workspace readback returned exactly one record.
- npm audit reported zero known dependency vulnerabilities at the time of the run. The local Docker build and container smoke test passed, covering 160 graph reads, access checks and MCP memory recovery. GitHub CI passed on the comparison release. That result applies to the previous tree.
- The pre-redesign Chromium run passed all 36 desktop and mobile tests in 46.5 seconds using the original timeouts. The 5,000-node, 10,000-edge fixture took 1.675 seconds from load through selection in that run. The final desktop screenshot showed the complete explorer footer and both actions.

## Sign-in and landing page follow-up

The signed-out page uses a static checkout example with no private data or client scripts. The workspace bundle stays behind the account gate. A simulated token exchange failure followed by a successful sign-in preserved the repository and file query. The live sign-in endpoint returned a redirect to auth.netgarage.in with the registered CodeMap callback, S256 and the expected identity scopes. This check stopped before account authentication. A real signed-in session remains a release check.

The redesigned build passed all 81 cloud tests and 36 Chromium tests. The landing page was checked at 320, 390, 912 and 1440 pixels. The large graph fixture reached selection in 1.042 seconds. The live provider authorization endpoint returned HTTP 200 without credentials.
