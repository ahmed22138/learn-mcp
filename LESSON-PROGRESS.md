# Lesson progress (the teacher's bookmark, not graded)

Step: 07 Multi-tenancy
Done: prompts 1-5 + optional SSO + cross-tenant suite; npm test 286/286; deployed https://learn-mcp-step-07.devmcp.workers.dev/mcp (both Hyperdrive configs, all migrations). Learner owes the REASON in TENANCY.md (line 50).
Done: prompt 5 code. KV learn-mcp-step-07-settings (SETTINGS_CACHE) created; migration 0008_company_settings; src/settings.ts, company.ts, company-tools.ts; /accept-invitation page; requireEmailVerificationOnInvitation; tests company-tools.test.ts (+ tools.test, two-companies). Tenants lookup deliberately NOT cached (TENANCY.md). Typecheck + 22 unit tests + tools/list check pass.
Done: optional per-company SSO (OIDC). @better-auth/sso 1.7.32; D1 migration 0002_sso_provider (local only, remote not yet); /company-sso page; SSO button on /sign-in; provisionUser adds as member once (org provisioning off); test/sso.test.ts 5 pass. Real IdP round trip + DNS check in Workers untested.
Done: test/tenancy cross-tenant suite (A shared vs B dedicated, both ways); npm test 286/286 pass; results in TENANCY.md. DEPLOYED learn-mcp-step-07 (Hyperdrive 472a28.../70e3ab..., D1 0002 remote, Neon 0007-0008 both DBs, db_query log line). Learner now tries prompts in Claude + ChatGPT (two users, two-company picker, refused cases), watching live log.
Done: Alice tested in Claude + ChatGPT (claude.png, chatgpt.png = one user only). .secrets.step-07 git-ignored.
Left for learner: Bob round (member refused, picker both ways, removal) + screenshots of 2 users and a refused cross-company request; TENANCY.md reason line (line 50); NOTES.md (URL first, reflection last); Talk it through; then commit, tag step-07-done.
Next: prompt 6 (helpers already exist from prompt 3: check what it adds). Ask: why can't an invitee accept today, and what would fix it?
Check again later: why the envelope leaves out the role; why the router must never fall back to the shared DB; why migrate-all refuses a role without BYPASSRLS.
Step 06 open question (never answered): which date should create_order accept for a Karachi customer at 00:30 local?
