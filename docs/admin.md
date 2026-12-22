# Administration, account approval and compact archives

The admin page loads cached project measurements, with server pagination and name search. It never parses student CSVs, walks folders, counts Git commits or runs maintenance during a list request. A persisted job queue runs disk work in a Node worker thread. Inventory is refreshed at startup, daily, and through the refresh controls. The tables show measurement time, missing folders, failures, job progress and reclaimed bytes. Measurements may be stale until the relevant inventory job finishes.

## Deployment

Account emails include HTML and plain-text versions, personalized greetings and an AMCUI signature. After successful email verification, every address in `AMCUI_ADMIN_EMAILS` receives the requester's name, username, email and a link to administration. Set this list to your administrators' real addresses in production; an empty list sends no admin notifications. The local Docker Compose Mailpit setup defaults to `admin@example.org` (override with `AMCUI_ADMIN_EMAILS`). Activation emails include a direct sign-in link.

Use Node 26, Redis with persistence enabled, and the existing production image with AMC, GraphicsMagick and Ghostscript. Run **one server instance** against a project directory: HTTP/AMC operation tracking and Yjs document locks are process local. The Redis job lease coordinates jobs but does not make the rest of the application safe for multiple server processes. Jobs resume from Redis after a restart; failed jobs expose their error and a Retry action. Back up Redis, the project directory and `YPERSISTENCE` together before rollout and before the first destructive maintenance run. This change does not deploy or archive production data automatically.

Configure `AMCUI_SMTP_HOST`, `AMCUI_MAIL_FROM`, and `AMCUI_WEB_URL` to enable public registration. `AMCUI_WEB_URL` is the externally reachable frontend base URL. Set `AMCUI_SMTP_PORT` (default 587), `AMCUI_SMTP_SECURE=true` for implicit TLS on port 465, and optional `AMCUI_SMTP_USER`/`AMCUI_SMTP_PASSWORD`. STARTTLS is required on other ports. `AMCUI_ADMIN_EMAILS` is a comma-separated notification list. Without SMTP configuration, registration is unavailable and existing users can still sign in. The admin page reports delivery configuration, queued messages and retry failures; message bodies and verification links are never returned by that endpoint. Failed delivery retries with backoff; expired and superseded verification messages are discarded.

Existing credentials are grandfathered as active, with unknown creation/activity dates. There is no migration that disables existing accounts. New users request an account, verify a single-use email link within 24 hours, and wait for admin approval. Verification never signs them in. Admins approve, reject, disable and enable through the admin interface. Account state and session version are checked by HTTP authentication, collaboration connections and MCP. Revoking an account or changing its password/MFA invalidates existing JWTs and MCP grants. Account merges transfer project memberships and activity to the surviving login, preserve its password and MFA, revoke both accounts' sessions/grants, and retire the source login. Administrator roles are not transferred and the last active admin is protected. Historical Git/exam attribution is preserved. A failed merge keeps affected accounts inaccessible until the job is retried; its journal makes retries safe.

Use the edit buttons beside Name and Email in the Users or Approvals table to add or correct account details. Names are trimmed, required and limited to 150 characters; casing and accents are preserved. Name changes are audited and preserve account access and email verification. Email addresses are trimmed, lowercased and unique across accounts. Email changes are audited, preserve account status and sessions, and clear verification of the previous address. Old verification links and queued verification messages are invalidated. Users with unverified accounts must resend verification from the sign-in page after an address change. Merging and retired accounts cannot be edited.

For a fresh installation without an existing administrator, run the explicit bootstrap command inside the backend container:

```sh
node /amc/apps/server/dist/admin/bootstrap.js
```

Use an interactive terminal. It asks for a username and a hidden password of at least 12 characters, grants the admin role, and refuses to overwrite an existing account or replace an existing administrator. `AMCUI_REDIS_URL` can override the default `redis://redis:6379` for this operator command. It never runs at server startup. Configure MFA after the first login.

## Activity and operational information

Successful login and human project use are recorded separately from MCP access. Admins can review last login, human activity, MCP activity and project membership. The inactive filter means **24 months since known human activity**; missing history is displayed as Unknown and never proves an account unused. Deactivation, merging and archiving remain explicit actions. Audit entries contain actor, action, target, time and outcome, are kept for 365 days, and exclude exam content, credentials and tokens. Jobs keep their own actor/outcome records. The admin metrics endpoint reports request counts, errors, throttled requests, average/maximum HTTP latency, inventory freshness, pending approvals and mail delivery state. Request counters restart with the process; they are operational diagnostics, not a historical monitoring system.

Configure `AMCUI_TRUST_PROXY` with the actual trusted proxy IPs/CIDRs before relying on per-IP throttles behind a proxy. Defaults are 600 API requests/IP/minute, 30 authentication requests/IP/15 minutes, and 10 unsuccessful or incomplete authentication attempts/account/15 minutes. Redis unavailability makes request protection fail closed. See [security.md](security.md).

## Compact archive

Archiving permanently freezes a finalized project in its normal interface. Edit remains browsable, Grade shows saved student values, scores and statistics, and Options remains readable. Scan and Git history are unavailable. Editing, importing, regrading, annotation generation and preview generation are blocked through HTTP, collaboration and MCP. Copy the project or selected questions into an active project to continue working.

Project members can rename or delete archived projects in Options under Advanced. These actions are unavailable while archiving is running. Renaming preserves the archive and its read-only status.

Project members can archive from Options; administrators can also archive individual projects or selections from Admin. Both use the same queued job and confirmation. Options shows project-specific progress and errors; failed cleanup can be retried there or through Admin jobs.

Before cleanup, the worker drains operations, database handles, previews and Git work. It requires valid grading databases and current corrected PDFs covering every captured copy and page. Final PDF timestamps are checked against automatic/manual capture changes and AMC's annotation source-change timestamp. Missing, corrupt, stale or incomplete annotations, unsupported capture image schemas and failed captures recorded by AMC stop the job before any scan is deleted. Extra files in `scans/` do not block archiving. Cleanup permanently removes the entire folder, including files that AMC never referenced. Resolve the reported issue and annotate all papers before retrying.

The project stays in its existing directory. Questions and assets, settings, students.csv, imported grade files, final reference PDFs, individual corrected PDFs and numeric AMC databases are retained. For both active and archived projects, the server generates all-pages and first-pages PDFs in memory on request. It stores only the individual corrected papers. Archived downloads follow the recorded student and copy order. ZIP downloads stream the retained corrected PDFs.

A small root archive.json records finalization, preserved file checksums and cleanup progress. There is no separate archive viewer or snapshot directory. After publishing that durable marker, the worker clears Yjs history, removes Git history, original scans, derived scan images and temporary build/preview files, empties capture image BLOBs and compacts capture.sqlite. Numeric capture metadata remains available to the normal statistics queries. Saved grades are neither recalculated nor autosaved when browsing.

Validation failures leave the project active. Once the durable marker exists, the project stays frozen even if cleanup fails or the server restarts. Retry completes cleanup from the retained files. No unlock or legacy snapshot migration is provided; old experimental archives are disposable. Maintain external backups according to your retention requirements.

Do not run manual scan cleanup or Git maintenance concurrently with the server. Use queued Git GC for active projects and archiving for finalized projects.

## Validation

Run `npm run type-check`, `npm test` and `npm run test:web`. Set `AMCUI_TEST_REDIS_URL` to a disposable Redis instance to include account/mail/job integration tests; those tests flush their isolated database and must never point at production Redis. Fixtures cover SQLite image BLOB compaction, PDF completeness, extra scan files and failed captures, corrupted retained files, account approval, revocation, interrupted merges, failed email and job recovery. Production builds need `SENTRY_AUTH_TOKEN` only when uploading sourcemaps; set `AMCUI_DISABLE_SENTRY=true` for local build verification.

`container-smoke.mjs` verifies real AMC PDF generation, OAuth and collaboration inside disposable Linux infrastructure. Run `container-admin-smoke.mjs` **inside its disposable server container** to verify the complete archive HTTP flow, numeric database preservation, scan deletion, on-demand PDF downloads, fresh copying, malformed login handling, MFA session revocation and last-admin protection. Both scripts seed synthetic test accounts; neither should run against production. The HTTP fixture supplements validation against a representative project generated by the installed AMC version.
