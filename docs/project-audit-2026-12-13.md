# CodeMap project audit
13 December 2026 · Local working tree · No deployment

## Release decision

Keep testing locally. Before inviting teams, address the build handoff, graph accuracy, source access, repository lifecycle and agent permissions. A green build currently gives little assurance that these workflows work together.

**P1** means address before a shared pilot. **P2** means a user-visible defect or scaling risk to handle next. **P3** covers polish and secondary clients. Reproduced findings use disposable fixtures, mocked GitHub responses or the signed-out local browser. Review findings follow code paths and identify risks without claiming production incidents. Paths are relative to the project root at audit time.

## P1 · Correctness and readiness

### 1. A clean checkout lacks the web service — verified in Git

Git lists zero tracked files under `src/cloud/`. The cloud bundler configuration, Dockerfile, multiple context modules and tests also appear as untracked. The local builds use them. A delivery containing only tracked changes would omit them.

Review the file list individually, including ignore rules and any local credentials. Verify a clean checkout of the intended revision with dependency installation, all builds and the complete test matrix before distribution.

### 2. A valid file can have unreachable source — reproduced

`src/cloud/Workbench.ts:95–106` and `src/cloud/web/workbench.js:1216–1217`. A single-line Markdown file with 30,003 characters ending in END returns start, end and total lines all equal to 1. The response cuts off END and suggests a narrower range. Next is unavailable. Separately, 250 lines of 610 characters produced pages 1–37, 38–74, 75–111 and 112–148. Previous subtracts 120 and jumps from page four to line 1.

Return continuation positions that include an offset within a line. Retain the previous cursors per tab. Walk a multibyte fixture in both directions and verify complete source with no gaps, duplicates or split characters.

### 3. Nested TypeScript projects lose real dependencies — reproduced

`src/context/ContextIndex.ts:197–212,240–258`. Create pkg/tsconfig.json with baseUrl set to "." and paths mapping "@lib/*" to ["./*"]. Import a value from "@lib/b" in pkg/a.ts with that export in pkg/b.ts. The index reports no dependency. This can hide an affected file in impact analysis and invalidate a path trace.

Resolve from the importing file's applicable configuration, cache by project and invalidate when configs change. Test two packages using the same alias for different files, inherited configs and a config-only edit. Surface unresolved imports separately from files with no imports.

### 4. A workspace can mix revisions — review

`src/cloud/server.ts:221–251`, `src/cloud/network.cjs:180–192`, `src/cloud/web/workbench.js:483–509,583–608,1198–1203`. Requests can acquire different snapshots. The network caches a loaded flag without comparing revisions. An individual source load can advance the revision display while older graph data remains. A failed selection can leave previous code visible with feedback in a hidden diagram.

Use a workspace revision across graph, tree, source and trace requests. On mismatch, offer a coherent refresh and mark stale content explicitly. Test by opening revision A, syncing B with a deleted file and a changed import, then selecting an old node without manual refresh.

### 5. Reconnecting a renamed repository preserves its old name — reproduced with a mock

`src/cloud/Enrollment.ts:29–34,43–71` and `src/cloud/github.ts:89–94,146–151,215–219`. Enroll foo/r0, change GitHub's response to foo/renamed with the same installation and repository IDs, then enroll again. The response says foo/renamed while the active repository still says foo/r0. Checkout uses the stored name. A redirect or missing repository can leave sync disconnected.

Reconcile canonical names by verified ID, persist the change atomically and update the sync target safely. Check that the new name survives restart, including a rename during sync.

### 6. There is no complete disconnect and cleanup flow — review

`src/cloud/Enrollment.ts:16–34,55–71`, `src/cloud/server.ts:126–136`, `src/cloud/github.ts:193–227`. Stored enrollments count toward a shared 100-project cap. Polling continues for enrolled projects. Cleanup only knows revisions registered in the current process. An old checkout can remain after restart. Losing access and deleting stored data are separate operations.

Define who can remove a shared repository versus hide it personally. Provide a disconnect action, cancel work, invalidate grants, drain readers, reconcile leftover directories on startup and document retention for indexes, memories and receipts. Test restart, uninstall, active readers and capacity recovery without deleting other users' projects.

### 7. Agent grants include shared memory mutation — policy gap

`docs/cloud.md:63,137`, `src/cloud/GitHubBrowser.ts:178–201`, `src/cloud/server.ts:188–204,255`, `src/context/server.ts:87–108`, `src/cloud/web/index.html:338–351`. Repository readers can obtain agent credentials with tools to create, update and delete shared memory subject to session and revision checks. This is documented shared behavior. The connection dialog does not explain it or offer a read-only grant. This finding concerns CodeMap memory only. No GitHub source write was demonstrated.

Default to read-only access, make shared changes explicit and record the authenticated principal separately from agent-supplied labels. Test two readers, scoped grants, revocation and a session expiring during a write.

## P2 · Browser, sync and agent reliability

| Finding and evidence | Recommended change and acceptance check |
|---|---|
| **8. Picker lists repositories that cannot connect.** Mocked page 11 returned ID 1001. Authorization returned undefined because it stops after ten 100-item pages. See `src/cloud/github.ts:110–136` and `GitHubBrowser.ts:203–217`. | Use consistent, bounded discovery and authorization, preserving permission checks. Test page 11, partial final pages and revoked access. Distinguish incomplete lookup from denial. |
| **9. Slow dashboard responses can be discarded indefinitely.** Review of `GitHubBrowser.ts:169–176`, `Enrollment.ts:36–52` and `web/workbench.js:956–963,1068`. Sequential checks span all enrolled projects. Each 15-second poll supersedes the prior request. | Batch checks by installation for the signed-in user. Allow one outstanding refresh, then schedule the next with backoff. Simulate repeated 20-second responses and one failed installation. Show successful results without exposing unauthorized rows. |
| **10. Reindex acknowledgement can be misleading.** `GitHubBrowser.ts:182–185` returns queued even when `server.ts:126–136` skips an active job. A repository waiting behind another may still say Up to date. | Return actual queued, running or coalesced state. Test double-clicks and two repositories sharing the worker. Show completion time and a useful failure reason. |
| **11. Mobile trace finishes out of sight.** Reproduced at 390 × 844 in the sample. In Dependencies start Trace imports from checkout.py, switch to Files and choose orders.py. Files stays visible. The hidden graph shows a one-import path. See `web/workbench.js:540–608`. | Reveal and focus the trace result. Announce pending target, no path, failure and cancellation. Test mouse, touch and keyboard. |
| **12. Reload loses navigation.** Reproduced from Usage in the signed-out sample. URL remained / and reload returned to checkout.py. Review of `web/workbench.js:713–719,1510–1570` shows limited replaceState and no history restoration for individual screens. | Route dashboard, settings, graph and selected files. Verify back, forward, reload and revoked workspace handling. Keep secrets out of URLs. |
| **13. Coverage looks more complete than it is.** A Rust file was absent and skipped stayed zero. `src/context/Languages.ts:1–14` recognizes JS, TS, Python, Go, Java and Markdown families. `ContextIndex.ts:44,129–147` also bounds size. `src/cloud/Workbench.ts:33–76,105–106` reports indexed totals and caps details. | Show indexed, unsupported, oversized and unresolved counts with clear scope. Offer a file list for unsupported text where safe, plus progressive disclosure for large symbol and link lists. Test mixed-language projects and a file with over 100 symbols. |
| **14. Repeated indexing can be expensive.** Review of `src/cloud/github.ts:207–211`, `server.ts:242` and `src/context/ContextIndex.ts:72–78,108–175`. A new checkout refreshes twice and sequential reads can trigger further traversal even when parsing is reused. | Reuse an immutable index per GitHub revision while retaining change detection for local files. Instrument tree walks and compare first load and 100 same-revision reads. |
| **15. Large graph usability has no measured budget.** `src/cloud/network.cjs:93–165,202–211` runs layout and drawing on the main thread and reduces directional detail on dense views. Explorer search does not filter the network. | Benchmark first usable frame, pan, zoom and node selection on representative large repositories. Add find-and-center, folder/language filters, a direction legend and a keyboard-accessible list of neighbors. Move layout off the main thread if measurements warrant it. |
| **16. Memory results can be malformed JSON.** `src/context/server.ts:105–108` limits already serialized text using `retrieve.ts:14–28`. A cut through a record plus a plain text suffix breaks JSON parsing for structured consumers. | Apply limits to fields or whole records before serialization. Return a truncation flag and cursor. Test JSON parsing at minimum budget with long Unicode bodies. |
| **17. Agent connection management is incomplete.** `src/cloud/GitHubBrowser.ts:9,31–35,186–201` and `web/workbench.js:1000–1048`. In-memory grants expire with the session or restart. Multiple connections are difficult to identify by expiry alone. Local loopback endpoints limit remote use. | Name grants, show scope, last use, expiry and restart behavior, and provide connection diagnostics. Test two grants and revoke only the intended one. Verify remote client onboarding separately before promising install-free cloud access. |

Paths shortened in this table are relative to src/cloud unless otherwise specified.

## P3 · Metrics and secondary clients

18. **Usage can overstate intentional views.** The signed-out sample showed one file view after automatic opening. The render path also counts paging and refreshes. See `src/cloud/web/workbench.js:489,1259,1385,1522`. Label tab-local activity and separate intentional opens from renders before using these figures for account reporting.

19. **VS Code reports misleading metrics.** `src/services/ProjectAnalyzer.ts:364–392` measures maximum direct dependency count as depth and checks only reciprocal pairs for cycles. A chain of four nodes has depth three edges but reports one. A three-node cycle is missed. Define depth on the condensed graph and count cyclic components explicitly. Test chain, star, self-loop and three-node cycle.

20. **VS Code analyses can disagree on scope.** `src/services/ProjectAnalyzer.ts:60–90,113–172` uses the first root for the context index and a separate JS/TS workspace scan for other measures. The declared codemap.includeTests setting has no matching analyzer read. Align roots, exclusions and test inclusion, and test a multi-root workspace.

21. **Desktop controls have unreachable and stale states.** `src/desktop/renderer.ts:199–215,278–295` queries a missing export-kind control and falls back to Mermaid despite a JSON path in `main.ts:121–130`. Graph-limit notices can accumulate on redraw. An exact multiple of 20 memories can lead to a blank next page. Add the format control, replace the notice on redraw and use an explicit next cursor. Exercise both exports, repeated filtering and 20 versus 21 memories.

## Verification and remaining uncertainty

- Test compilation passed. Ran 38 context/agent tests, 3 graph view tests and 8 cloud tests. All 49 passed. Commands were `npm run compile-tests`, `node --test out/context/test/*.test.js src/cloud/test/*.test.cjs` and `node --test out/cloud/test/*.test.js`.
- `npm run compile`, `npm run cloud:build` and `npm run desktop:build` succeeded. Webpack reported dynamic dependency and renderer size warnings. Lint had 11 warnings and zero errors. `git diff --check` passed for tracked changes.
- The standard test:cloud script skips the CommonJS graph tests. The desktop workflow omits cloud checks. The VS Code test is a sample assertion. Add a clean checkout CI job, both cloud test groups and browser regression coverage for findings 2, 4 and 8–13. Convert disposable reproductions into committed fixtures.
- Live private GitHub authorization, external agents, native Electron and extension runtime behavior, sustained load and production infrastructure were outside the executed checks. No publishing or live repository changes. These findings are a prioritized engineering review, not a security certification.

## Local remediation follow-up · 13 December 2026

The sections above preserve the original findings. Use the table below for the implementation status. The service and test inputs are staged locally. The Git branch tip remains unchanged until a commit is made.

| Finding | Local change | Verification |
|---|---|---|
| 1 | Added web service, build inputs, tests and a cloud CI workflow to the index. | Exported the Git index into an empty directory. Installed 776 packages from the local cache with npm ci --offline --ignore-scripts. Ran builds, unit and browser tests from the export. |
| 2 | Send oversized lines intact up to the index file limit, bypass expensive highlighting for long input, and track previous page starts per tab. | Unicode single line, fixed and variable byte sizes, and browser forward/back tests. |
| 3 | Resolve TypeScript imports against the nearest project with per-build project caches. | Separate packages, inherited config, config-only edit and dependency comparison. |
| 4 | Require the selected index revision on follow-up reads. Return conflict on mismatch and offer a coherent reload. | HTTP conflicts for all five read types. Browser deletion and replacement source test. |
| 5 | Persist canonical repository names atomically by installation and repository ID. | Mocked rename, reenrollment and restart. |
| 6 | Admin-only disconnect removes local state and grants. Busy workspaces must drain first. Interrupted removals resume on startup. | Permission denial, held reader, abandoned checkout cleanup, removal, restart and no further sync on a retired object. |
| 7 | Default to read-only self-service memory. Require explicit write selection and admin rights. Record authenticated login separately. | Both MCP write paths, revoked mutation, denied non-admin, write grant and sign-out checks. |
| 8 | Use paginated readable-repository traversal with an overall timeout. | Mocked GitHub page 11 discovery and lookup. |
| 9 | Group checks by installation, limit concurrency, coalesce refreshes and back off after failures. | Shared installation call count, a simulated 21-second delay and partial availability. |
| 10 | Expose queued, running and failed sync states. Coalesce duplicate requests. | Repository queue transition, reindex HTTP request and disabled browser action. |
| 11 | Reveal and focus trace results on narrow screens. | Chromium at 390 × 844 using the sample checkout and orders files. |
| 12 | Restore dashboard, account pages, graph type and selected file through history. | Reload and back navigation. Manual workspaces request credentials again after reload. |
| 13 | Expose coverage, unsupported source names, unresolved imports and progressively rendered declarations and neighbors. | Mixed-language and oversized fixtures, a file with 105 declarations and browser coverage details. |
| 14 | Reuse immutable GitHub snapshots. Local indexes still refresh. | One download and identical snapshot references for 100 same-revision reads. |
| 15 | Add graph find, folder and language filters, direction guidance and deterministic large-graph placement. | Edge remapping and Chromium interaction with a synthetic 5,000-file, 10,000-edge payload. The five-second test budget covers loading through file selection, excluding indexing. |
| 16 | Page oversized serialized memory as valid JSON chunks with a cursor. Add search offsets. | Reassembled and parsed long Unicode records at the 200-token minimum. |
| 17 | Add grant labels, scopes, expiry, last use, workspace availability and local endpoint guidance. | Simulated GitHub grant creation, list, revoke and sign-out. No external cloud agent was contacted. |
| 18 | Count explicit file opens separately from renders. Label activity as tab-local. | Sample startup reports zero opens. |
| 19 | Compute depth on the condensed graph and count cyclic components. | Chain, star, self-loop and three-node cycle. |
| 20 | Share trusted multi-root discovery and test exclusions. Class and complexity analysis still require JavaScript or TypeScript. | Node fixtures and installed VS Code in a separate profile with two roots. |
| 21 | Add explicit full-project export formats, remove old graph-limit notices on redraw and fetch one extra memory to decide whether Next is available. | Electron writes JSON and Mermaid to temporary files and exercises 20 and 21 memories. Notice removal was checked in code. |

### Repeating the checks

Run npm run test:context, npm run test:cloud, npm run test:web, npm run desktop:build, npm run test:desktop and npm test. The web suite uses Playwright Chromium, with CODEMAP_TEST_BROWSER as an optional local executable override. The extension runner uses VSCODE_EXECUTABLE or the default macOS Visual Studio Code executable or code on other platforms. Keep browser and native tests on a development machine with a display.

The test runs used local data and simulated GitHub calls. They did not exercise a live private repository, an external hosted agent, deployment, or sustained concurrent production traffic. The GitHub installation and CodeMap enrollment have separate lifecycles. Removing an installation alone preserves workspace history. See docs/cloud.md for the disconnect procedure and retention policy.
