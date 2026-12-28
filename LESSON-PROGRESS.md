# Lesson progress (the teacher's bookmark, not graded)

Step: 06 Neon production (Hyperdrive, writes, row-level security)
Done: prompts 1-7. RLS + forTenant + data matrix + query check (223 tests pass); production branch step-06 migrated; deployed to learn-mcp-step-06.devmcp.workers.dev via Hyperdrive; secret files deleted.
Next: company seeded on step-06 (240 orders). Create an order in Claude and ChatGPT and save claude.png / chatgpt.png (paging + new order).
Then: NOTES.md (route, hours, what I built, my decisions, reflection), Talk it through, practice page step-06, commit + tag step-06-done in GitHub Desktop.
Open question for the learner: which date should create_order accept for a Karachi customer at 00:30 local on 29 Dec (still 28 Dec UTC)?
Check again later: why the query check needs a BYPASSRLS role; why WITH CHECK (true) leaks but no WITH CHECK doesn't.
