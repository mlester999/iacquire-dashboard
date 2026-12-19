# iAcquireOS Growth Partner release report

## December 19, 2026 release checkpoint

**NO-GO for production migration and authenticated release.** The linked Vercel project reported `dpl_6B8bYUpyPNfKRc5LDPCZVN8fcXfH` ready on [www.iacquire.online](https://www.iacquire.online), from `master` at `c7efb52486ca53dfa25421f652793e5c4c9c0047`. That revision includes the second sign-in design with five capability labels. The follow-up fixes are candidate changes. Only `codex/growth-partner-release-candidate` is targeted for hosted checks, with automatic Vercel deployment disabled.

The local read-only check reached PostgreSQL 17.11 through the expected Supabase project pooler. Client TLS 1.3 validated the certificate and hostname. The database reported no TLS on the backend session. At 07:53 UTC on December 19, the linked project's read-only SSL enforcement query returned `currentConfig.database=false`. [Supabase describes both sides of a shared pooler connection](https://supabase.com/docs/guides/platform/ssl-enforcement). Changing enforcement disconnects pooler clients. Review compatibility and obtain separate approval before any configuration change.

Vercel masks the manual production `DATABASE_URL`. The application checks the Supabase project reference, but that check does not establish the database name, connection mode or port. The integration-managed `POSTGRES_URL` and a public project reference cannot prove the deployed driver's effective destination. Verify the target and both transport legs before any export or migration.

The observed ledger matches 113 of 140 repository files, including the separate 0084 entry in the inventory. All 27 files from 0120 through 0146 remain pending. Absent columns include `tasks.idempotency_key`, `conversation_messages.sender_verified` and `organizations.creation_key`. Task creation, inbound-message handling and workspace creation require particular care. Keep authenticated rollout, imports, schedules, provider writes and outbound activity on hold. An observed SQLSTATE 57014 during setup maintenance means a query was cancelled. The available logs do not establish the cause. The standard CA fallback warnings indicated use of the bundled trust root.

### Database compatibility

Only the expected changes from 0119 to 0146 were checked against the linked endpoint. The catalog check used a read-only, repeatable-read transaction and rolled it back. Fourteen new tables, 184 columns, seven functions, 53 indexes, eight triggers, 161 constraints, 91 non-owner grants, 12 policies and 14 table-level RLS settings were absent. The existing `chat_conversations.user_id` disallows the null user required by a shared conversation. The existing default and check constraint for `web_chat_widgets.ai_role_key` still lack the Growth Partner behavior. A full comparison of managed roles, effective privileges and pre-existing definitions belongs in the approved target rehearsal.

| Synthetic PostgreSQL 17.12 check | Evidence |
| --- | --- |
| Baseline | Four fictional workspaces, 18 people, 384 application tables and 113 ledger entries. Managed Supabase objects were emulated. |
| Custom archive | 3,165,342 bytes, 5,760 archive entries, SHA-256 `dab994bcaf8715e7bb28461cdc8a24b42d6c2780547f6075fd1cae8a4ba4b5b4`. |
| Two isolated restores | Both matched 8,219 rows and 20,308 normalized catalog facts. Four CHECK expressions had equivalent grouping of range bounds. The two restores took 27.621 and 15.906 seconds. |
| Upgrade | All 27 files matched an independent clean bootstrap after each step. Final inventory was 140 ledger entries, 398 tables, 8,232 rows and 20,978 schema facts. Of 2,715 historical sender flags, 600 were verified with zero mismatches. Tenant checks found no violations across 124 populated tables. |
| Locks and recovery | Transactions took 1.925 seconds in total without competing traffic. Exclusive locks included conversations and messages at 0121, tasks at 0137, inbound message history at 0140 and organizations at 0141. Production downtime remains unknown. A second restore recovered the baseline. Intervening production writes would require reconciliation. |

The separate embedded rehearsal passed all eight sections, including 139 ordinary migrations, alternate placement of 0084, 68 rollbacks and replay over a 7,198-row baseline. Review any data held in columns that a rollback would drop, particularly the research role at 0123 and saved setup wording at 0124. Synthetic runs cannot establish production backup integrity or predict production downtime.

The [current tracker](MASTER_COMPLETION_TRACKER.md) records the fixes under evaluation. The isolated browser matrix covered 27 page and role combinations at seven light widths and two dark widths. All 243 captures had visible headings without horizontal overflow. Automated checks reported zero violations in 108 WCAG 2.1 A/AA scans. The local scheduler returned 401 without authorization, ran one due occurrence, skipped paused work and created no duplicate after restart. Use fresh workflow receipts on the pushed SHA for release decisions. A production export, migration, deployment and authenticated smoke test each require a separate owner decision.

## Historical record from November 20, 2026

The sections below describe earlier source revisions. Branch status, screenshots, test counts, approval requests and readiness estimates are historical.

## Completion mission

The candidate continues from the clean `7f934022596f8399c581d8f2b3d51a2b511ae388` worktree, with the earlier capability restoration, Business Brain confirmation and migration operation commits intact. This pass redesigned sign-in, improved the day-to-day workspace and fleet views, hardened the permanent conversation, and closed gaps in connected knowledge and acquisition. The separate original worktree kept its staged work.

### Product and browser evidence

| Surface | Change | Chromium evidence in the candidate worktree |
| --- | --- | --- |
| Sign-in | Responsive light/dark sign-in with an original central Growth Partner artwork, six capability labels and a mobile form-first layout. The existing auth actions handle sign-in, registration, invitations and recovery. | `.data/login-qa/redesign/report.json`, the fourteen screenshots in the same directory, and `.data/mission-qa/login-before-light-1440.png`. |
| Public product and demo | Single-partner positioning across product and sample workflows. Demo results identify their fixture status. Pricing remains $1,499 setup with optional $299/month maintenance. | `.data/release-qa/product-viewport/landing-1440.png` and `demo-1440.png`. The demo matrix uses the local demo preview route. |
| Onboarding and workspace | Onboarding and its welcome route present one shared partner. Dashboard and Control Center surface saved readiness, Business Brain, work, integrations and approval activity. | `.data/release-qa/product-viewport/onboarding-375.png`, `dashboard-1440.png`, `control-center-320.png` and `conversation-1440.png`. |
| Super Admin | The Growth Partner fleet leads with tenant readiness, failure evidence and migration review. Previous profiles remain available for compatibility and operational history. | `.data/release-qa/product-viewport/super-admin-1440.png` and `super-admin-tenant-1440.png`. |

The [terminology audit](product-terminology-audit.md) covers public surfaces, account setup, the workspace, administrative tools, notifications and templates. It identifies retained route keys, role IDs, human staff labels and historical context. The in-repo public page is `/product`. Any independently maintained marketing repository has its own release scope.

### Application workflows and remaining limits

| Area | Implemented and exercised | Remaining gate |
| --- | --- | --- |
| Conversation, Business Brain, preferences and memory | The durable shared thread supports history, paging, refresh and stop/retry. A dropped refresh releases the composer. Explicit onboarding confirmation, versioned facts, controlled settings and app memory continue through the existing tenant-scoped services. | Pinned Hermes runtime receipt and separately approved real-model grounding, appropriate tool selection and memory behavior. |
| Acquisition, CRM and qualification | Customer CSV and approved source adapters feed qualification and review. Reviewers can supply missing first-party evidence. Live source reservations require the matching request and execution lease. Approved CRM imports lead into native company follow-up tasks, and reports identify source attribution. | A bounded, authorized real-source run. The [source acceptance procedure](acquisition-source-research.md) specifies hosts and limits. |
| Calendar, Work Board and scheduler | Native calendar and CRM actions use stored tenant permissions and approval. Work Board reads durable execution and approval states. | Hosted scheduler and calendar provider sandbox acceptance. |
| Notion and Airtable | Scoped OAuth, selection, pagination, field mapping, reviewed snapshots, stale source handling, backoff and disconnection. The implementation supports one selected source per provider and workspace, with on-demand sync. Notion page reads reject incomplete responses. Approved excerpts supply internal reference context. Confirmed Business Brain facts follow their explicit workflow. | Dedicated test apps and fictional provider accounts plus approval for the [bounded acceptance run](../workspace-oauth-integrations.md). Customer export currently omits retained provider snapshot history. |
| Migration, security and billing | Existing customer history remains in place. The local process exercises scoped migration plans, guarded rollback, access control and outbound-off behavior. Native payment and Automation Studio entitlement policies are retained. | Verify restore on target PostgreSQL before the owner takes an exact tenant cutover decision. All production actions remain approval-gated. |

The browser runs use fictional workspaces and exercise the real application with local authentication and an isolated database. Provider contract checks replace external HTTP with deterministic fixtures. Hosted Hermes acceptance exercises a pinned runtime with scripted inference. Real-model, live discovery and real OAuth acceptance remain separately authorized activities. See the [real-model plan](real-model-acceptance-plan.md) and [release and recovery runbook](release-runbook.md).

## Historical checkpoint through `50c0218f`

The sections below preserve the previous verification record and refer to the individual commits they name.

## 1. Executive summary

The candidate brings the portal, public product page, onboarding, demo and workspace operations under one AI Growth Partner. In the app, owners can use the permanent conversation, review versioned business knowledge, configure capabilities, stage leads, authorize native CRM and calendar actions, and inspect actual work and approvals. The release consolidates the verified `a818bbac` baseline and 56 divergent Claude commits. Work was integrated in an isolated development worktree. Follow-up work adds owner-admin ability restrictions, owner-reviewed migration staging, Notion and Airtable connection lifecycle, a loopback scheduler rehearsal and durable model acceptance metering. Hosted CI, pinned Hermes runtime acceptance, supported-provider sandbox acceptance and a controlled existing-customer transition remain open.

## 2. UI redesign

| Surface | What changed | Evidence |
| --- | --- | --- |
| Login and shared auth routes | Sign-in now pairs a single Growth Partner capability diagram with a dedicated form on desktop. Mobile brings the form directly into view. Email/password, reset, account requests, invitations, redirects and theme persistence use their existing routes. | `.data/login-qa/before-after-1440.png` and `.data/login-qa/report.json` |
| Public product and demo | `/product` explains one partner, the workflow and the existing $1,499 setup and optional $299/month maintenance. Signed-out root requests still lead to login. The demo can qualify a sample lead, accept or reject the decision, add the sample CRM record and produce a draft in browser state. | `.data/public-qa/report.json`, `product-1440.png`, `product-320.png`, and `demo-acquisition-1440.png` in the same folder |
| Control Center and client portal | The Control Center shows recorded runtime readiness, permanent chat, Business Brain, app memory, Work Board, approval and integration links. A server-derived status shows when outbound is stopped. The overview uses saved workspace activity. | `.data/portal-qa/report.json`, `client-growth-partner-desktop.png`, `client-growth-partner-mobile.png` and `client-overview-desktop.png`. The exact-source signed-in smoke is `.data/hardening-browser-qa/report.json` |
| Super Admin | The fleet groups active Growth Partner identities and preserves previous role profiles. Tenant details show up to ten saved Partner schedules, the eight oldest pending jobs and eight most recent outcomes when the signed-in Super Admin has workforce access. The migration inventory now reports readiness blockers from the tenant’s schedule and retained-knowledge preview. | `.data/portal-qa/super-admin-growth-partner-fleet.png` and `.data/hardening-browser-qa/admin-partner-operations-1440.png` |
| Onboarding | Six stages guide business facts, goals, preferences, sales, knowledge and review. The verified preview presents one runtime in review. The Setup Center links authorized members to capability review, preferences, optional integrations and recurring work. A recorded ready state unlocks a contextual read-only question in the permanent composer, where the member must send it. | `.data/onboarding-qa/report.json` and its four screenshots. Exact-source Setup captures are `.data/hardening-browser-qa/setup-next-steps-375.png` and `setup-next-steps-1440.png` |

## 3. Six-employee references and identity audit

The sign-in showcase uses a single Partner diagram in place of the previous employee gallery. The public product page, demo room and demo access email, onboarding, client overview, calendar, CRM reports, inbox, Work Board, setup, notifications, AQi guidance and Super Admin fleet use the unified identity. The source checks cover both the new public overview and shared portal components.

Internal role keys, old URLs and aliases, administrative profile records, previous profile activity, and stored conversation and audit history remain supported. The existing human appointment-setter role still uses its staff label. Legacy profile cards and data appear with their historical or administrative context.

## 4. Functional workflows and evidence

Real inference and live provider acceptance remain open across all workflow stages below.

| Stage | Application behavior | Verified scope |
| --- | --- | --- |
| Business onboarding → Business Brain | Create one tenant Partner and first version from approved onboarding answers. Revisions stay reviewable as versioned Brain records. Setup guides permitted members through controls, optional connections and scheduled work. Preferences shape run context within capability permissions. | Disposable app acceptance and Chromium preview with scripted setup data |
| Business Brain → permanent Partner | One durable conversation with paging, context, action results and review. Workspace memory has owner/admin correction and removal, bounded retrieval and tenant checks. | Isolated app and UI tests. Real model acceptance pending |
| Discovery → qualification | Approved OSM or exact-allowlisted website adapters honor tenant request and spend caps. Owners/admins can stage a company CSV with provenance. Saved criteria and duplicate checks route incomplete and conflicting evidence to review. | Bundled source fixtures and disposable CSV tests. Live source acceptance pending |
| Qualification → approval → CRM | Review and owner approval precede approved import. Company deduplication and tenant boundaries persist across retries. CSV produces workspace-supplied company records with no inferred contact entitlement. | Native application services on disposable PGlite with Work Board and audit evidence |
| Work Board and schedules | Durable queue, running, awaiting approval, blocked, failed, cancelled and completed work states. Effective permissions and work lease checks apply at execution. | Native loopback Next.js rehearsal and synthetic queued-runner and approval suites. Hosted scheduler activation separately gated |
| Appointments and follow-up | Authorized native calendar, appointment and CRM task actions. Follow-up drafting and workspace safety stay behind recorded permissions and approval. The outbound master switch defaults to false. | Isolated app and calendar fixtures. External provider acceptance pending |
| Reporting | Activity, origin, qualification and CRM outcome use persisted app evidence. Source health distinguishes current approved traffic, unclassified history and synthetic fixtures. | DB-backed fixture and workspace-list tests |

## 5. Test results

Browser evidence covers 20 sign-in width/theme cases, four sign-in axe scans, nine public product widths, two showroom widths, the authenticated portal/fleet smoke, and 66 onboarding preview checks. A historic login image is paired with the new sign-in capture. Screenshots were viewed. Browser checks ran on integrated development snapshots with local accounts and fixtures. Keyboard checks covered login. Axe reported zero violations at 320px and 1440px for `/product`, at 375px for the acquisition showroom section, and at 320px and 1440px in both login themes. The exact-source signed-in smoke covered 11 route/viewport cases with no browser errors or external requests. The mobile hero description spans 301 of 341 pixels at 375px, and the time-zone action is 44px high. Broader authenticated accessibility and hosted authentication acceptance remain open. In development, framework warnings included the screenshot caret style interacting with hydration and a logo loading hint. The functional checks recorded no uncaught portal page errors.

Focused checks covered CRM import, qualifier and duplicate behavior, source budget policy, messaging dispatch and retry, sender proof, tenant isolation, chat paging, native calendar and Work Board, frozen approvals, setup and retained role compatibility. The current lockfile reports zero known npm vulnerabilities, including development dependencies. Runtime remediations changed only the Hono HTTP package family. The later patch changed the affected lint tooling and preserved the cross-platform optional dependency entries.

| Gate | Result |
| --- | --- |
| Integrated follow-up regression | Passed on `50c0218f`. 954 files passed and two were skipped. Tests were 14,195 passed, 102 skipped and zero failures. The optional Chromium chat case ran and passed. Evidence is in `.data/release-qa/follow-up-final-regression.json` and `.data/release-qa/follow-up-final-regression.log` |
| Integrated preflight | On `50c0218f`, application and scripts typecheck, repository ESLint with two existing AQi warnings and zero errors, and Next.js 16.4.5 Turbopack production build passed. The build generated 17/17 static pages. Evidence is under `.data/release-qa/follow-up-final-*` |
| Previous verified local full Vitest regression | Passed on `22ab1fd2`. 951 files passed and two were skipped, with 14,176 tests passed, 102 skipped and zero failures. The optional Chromium chat layout case ran and passed. Evidence is in `.data/release-qa/candidate-regression.log` and `.data/release-qa/candidate-regression.json` |
| Earlier full Vitest regressions | The first run on cfa220d2 reported 14,147 passed, 10 failed and 103 skipped. The second full run on 3a60ab2a covered 952 files and reported 947 passed files, three failed files and two skipped files. Tests were 14,162 passed, three failed and 103 skipped. The final changes correct two fixtures and restore exact approval for linked feedback drafts. Dependency-affected and direct regression results are recorded separately |
| Application and scripts TypeScript | Passed on `22ab1fd2` with the locked dependencies. Evidence is in `.data/release-qa/candidate-typecheck.log` |
| Repository ESLint | Passed on `22ab1fd2` with zero errors and two unused-import warnings in the existing AQi service. Evidence is in `.data/release-qa/candidate-lint.log` |
| Affected tests after feedback approval changes | `362f5cfb` ran 716 dependency-affected files with 713 passed, one failed, and two skipped. Tests were 11,130 passed, one failed, and 66 skipped. The opt-out fixture reproduced cancellation bookkeeping that recorded a different stop reason across already-claimed steps. It produced zero outbound messages |
| Scheduler, messaging and approval regression | `29b8f1d3` passed 241 tests across all 12 selected scheduler, messaging, opt-out, feedback, booking, approved workflow, billing-plan and acquisition suites. Log and machine-readable results are in `.data/release-qa/verified-tests.log` and `.data/release-qa/verified-tests.json` |
| Final onboarding, admin, migration and chat checks | `d8636c87` passed 318 tests across all 15 selected suites, including the enabled Chromium layout test. Evidence is in `.data/release-qa/hardening-tests.log` and `.data/release-qa/hardening-tests.json` |
| Mobile readiness and emergency status | The isolated responsive panel suites passed 73 tests across four files. Three outbound and pause suites passed 25 tests. The exact-source Chromium check confirmed readable mobile layout and the inactive emergency pause label. The badge reflects the recorded emergency pause switch. |
| Optimized Next.js build | Passed on `22ab1fd2` with Next.js 16.4.5 Turbopack. Compilation took 37 seconds, build-time TypeScript took 68 seconds, 17/17 static pages generated and exit code was 0. Build egress was limited to `fonts.googleapis.com` and `fonts.gstatic.com`. The earlier integrated Webpack retry exceeded its 8 GiB heap. Evidence is in `.data/release-qa/candidate-build.log` |
| File-backed app-owned memory and conversation restart | Passed on `22ab1fd2` for tenant isolation, canonical conversation and search, app memory and prompt context, goals, reviewed legacy knowledge, paused schedule and Work Board recovery. The paused schedule did not execute. Evidence is in `.data/release-qa/candidate-restart.log`. Hermes-native memory is a separate runtime check |
| Integrated migration rehearsal | All eight sections passed on `c0a2a788` with 136 applies through `0143`. The rollback restored all 7,198 original rows across 65 down migrations. Forward replay matched the fresh schema. Evidence is in `.data/release-qa/follow-up-migrations.json`. The final source preserves the same migration SQL and rollbacks. Renewed procedure sections A and H passed on `50c0218f` with the updated prerequisite registry |
| Prior migration rehearsal | All 134 apply through 0141. A/B/C/F/G/H passed in the initial rehearsal. After correcting cleanup of known synthetic sender proofs, B/C/D/E passed at the same fixture scale. The guard refused with verified proof present and the approved disposable rollback restored all 7,198 baseline rows across 63 down migrations. Replay matched the fresh schema |
| Hermes overlay/operator and scripted acceptance harness | Python collected 95 tests. 61 passed, 34 skipped. Pinned container runtime is a separate gate |
| Follow-up evidence | 125 integrated focused tests passed, along with 37 navigation tests, 15 OAuth and sealed-secret tests and 11 CRM QA isolation tests. Nine new metering tests ran as part of the 41-case Python worker suite, with four environment cases skipped. Twenty-two signed-in browser cases returned zero axe WCAG 2.1 A/AA violations on `fde9d6ba`. One development server stream-write diagnostic was logged. The recorded route responses all succeeded without uncaught page errors. Browser evidence is in `.data/follow-up-accessibility/report.json` |
| Loopback HTTP scheduler | Passed on `c0a2a788`. The real Next.js route rejected an anonymous call and completed a due native review once. A paused schedule produced zero work. Repeat and restart ticks created zero duplicates, and no messaging, delivery or Hermes runs appeared. Evidence is in `.data/release-qa/follow-up-exact-scheduler.json` |
| GitHub Actions on candidate SHA | The candidate branch remains local, pending GitHub account authorization. There are no candidate CI URLs yet. The branch workflows cover the application regression and pinned two-tenant Hermes in separate jobs |
| Historical pipeline at `a818bbac` | [Regression and build](https://github.com/mlester999/iacquire-dashboard/actions/runs/44450240411), [two-tenant synthetic Hermes runtime](https://github.com/mlester999/iacquire-dashboard/actions/runs/44450240588) |

### Findings closed during validation

The first follow-up full run was superseded after 133 test-file results. It caught a payment prerequisite on reducing capability access and two CRM rollback tests that did not include the new migration-plan table. The editor now lets an authorized unpaid owner reduce access while provisioning stays gated. The newest-first rollback fixture follows `0142` before `0120` and exercises the actual Native CRM data guard. The OAuth migration runner now checks its prerequisites explicitly, and Sites QA pins the provider app credentials off. Focused verification passed 31 billing and capability tests, 17 rollback and migration-plan tests, and 45 migration, OAuth and isolated QA tests.

The engine now binds workflow approval to the exact recorded workflow version and send step. Retention and appointment reminders use their own standing authorization, persisted recipient and step or occurrence, and repeat their checks at dispatch. The tests assert refusal for an unrelated message, changed template, missing consent or expired authorization. A ready canonical Partner assignment is a no-op and an offline Partner produces a blocked outcome. The integration hub reads Slack status through the managed Studio path, with a status-unavailable fallback that preserves native cards.

The remaining focused corrections cover Inbox emergency fallback with required message purpose, rollback across sender proof migration, explicit offline research submissions versus execution usage, truthful empty Analytics, removal of retired customer copy, and the shared 12px type floor. The opt-in Chromium chat fixture initially dropped Tailwind's theme layer because it passed a UTF-8 signature directly into an inline style tag. Decoding as UTF-8 and rendering in standards mode restored valid measurement. All 39 chat UI tests passed, including the four-width browser case on `d8636c87`.

The second full regression found three follow-ups. Verification repeats on `29b8f1d3` and `d8636c87` were superseded when the source changed and were stopped after 172 and 25 test-file results respectively. The local full runs skipped 64 pinned Hermes integration and hot-reload cases, 29 POSIX profile-view checks, seven captured outbound HTTP checks, one Bash preflight and one opt-in real-model input export. The JSON report records each case. The appointment fixture now follows a real saved due date. The reserved-profile fixture now checks the conflict code and current wording. For linked feedback, a recorded individual approval authorizes only the exact draft and live linked survey, with explicit service consent checked before delivery.

## 6. Engineering completion estimates

These are rough scope estimates based on delivered app paths, retained behavior, acceptance evidence and open provider or rollout work.

| Area | Estimate | Main open work |
| --- | --- | --- |
| Overall engineering | Around four fifths | External provider validation, existing-customer cutover and final release evidence |
| Client-facing UI | Most of the requested surfaces implemented | Authenticated staging device QA and manual assistive technology coverage |
| AI Growth Partner | Most application paths implemented | Paid reasoning, model-selected tools and real-runtime behavior |
| Acquisition | Core app pipeline implemented | Confirmed live-source usage and supported provider expansion |
| Native CRM and Calendar | Core approved actions implemented | CRM and calendar sandbox acceptance |
| AI Work Board | Main application states and execution implemented | Hosted scheduler acceptance and observation |
| Integrations | Partial | Approved provider account validation for calendar, Slack, Notion and Airtable. Notion and Airtable content workflows need a separate scope. |
| Security | Core application controls implemented | Target-environment configuration, secrets lifecycle and restore readiness checks |
| Release readiness | Local candidate in validation | Exact-head hosted regression, pinned Hermes and rollout authorization |

## 7. Git state

- Candidate branch `codex/growth-partner-release-candidate`. Integrated source commit `50c0218f842b2c2c967a238d74bd88f5d2cb72cc`. The local head adds the release report, tracker and runbook documentation above that source. The original worktree retains its 506 staged entries, and unrelated worktrees were preserved. GitHub sign-in is needed for the candidate branch push. The candidate workflows select this branch for GitHub validation. The branch-specific Vercel configuration disables automatic Git deployments for it.
- Production baseline observed at `a818bbac08049f77d3aaa8a163313224bc641571` on `master`, rechecked through GitHub and the linked Vercel project at 07:30 SGT. Vercel reported deployment `dpl_9YkBiizAk3mQk8shQvf1BUwYT8b4` as ready. Production deployment, customer cutover, partner outreach, paid inference and live provider activity were outside this run.
## 8. Approvals before external validation and release

- GitHub needs an approved account sign-in for the exact release branch push. The pending approval is for Git Credential Manager to open the GitHub sign-in prompt for `mlester999/iacquire-dashboard` when running `git push --set-upstream origin HEAD:refs/heads/codex/growth-partner-release-candidate`. That isolated branch is configured to run GitHub checks with automatic Vercel deployment disabled. Acceptance requires the `hermes-inference-worker.yml` regression and Chromium workflow and the separate `hermes-client-acceptance.yml` workflow on the pushed commit. The candidate changes `.github/hermes-acceptance.trigger` for the path-filtered Hermes workflow. Verify both run receipts after the first push. Hermes acceptance runs on the Docker-capable `ubuntu-24.04` runner, with pinned Hermes v0.22.5, two fictional tenants, local scripted inference, denied test-container egress, tenant checks and Hermes-native memory recovery after runtime restart.
- Real inference needs a synthetic tenant scope, a dedicated DeepSeek test key, a verified staging connection to the meter and approval for model `deepseek-flash` at `api.deepseek.com`. The proposed ceiling is 432 provider attempts and $3. Atomic reservation, restart, and cap exhaustion passed against a local stub. Prove pinned runtime routing in the authorized staging scope. [Real-model acceptance plan](real-model-acceptance-plan.md)
- Live discovery needs owner approval for the synthetic tenant, exact Overpass endpoint and named domains, regional and request bounds, allowed data use, provider cost and infrastructure cap.
- External calendar acceptance needs approved Google and Microsoft test apps and redirect URIs, dedicated fictional accounts and explicit read/write scope. Managed Slack verification needs an approved test workspace and permission for the webhook test post. GoHighLevel requires an approved sandbox, synthetic records and separately scoped read and write operations. Notion and Airtable need approved test app metadata, redirect URIs and synthetic provider accounts for the implemented connection lifecycle. [Workspace OAuth setup](../workspace-oauth-integrations.md)
- Existing customer transition requires the named tenant, a review of its recorded migration ledger and source version, and a dated reconciliation of the Brain, capabilities, schedules and open work. The app prepares an unbound candidate and records the workspace owner’s exact plan decision. Verify a disposable restore on the target PostgreSQL major version before proposing a real cutover. Request separate exact approvals for hosted scheduler work, any migration or cutover, and production rollout. Keep outbound paused throughout acceptance. [Release and recovery runbook](release-runbook.md)

## 9. Final verdict

**NOT READY.** Full local regression, TypeScript, the production build, browser smoke, database restart and disposable migration checks passed within their recorded scopes. GitHub CI and the pinned two-tenant Hermes run are required on the pushed candidate. Paid-model and provider sandbox acceptance, live discovery, hosted scheduling and existing-customer cutover remain open. Notion and Airtable content import, sync and Growth Partner tool access remain outside the implemented connection health scope.
