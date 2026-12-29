Numbered Postgres migrations for Neon (0001_name.sql, 0002_name.sql, ...).
Apply them as the owner role (0009 also turns on the vector extension in each database) with npm run db:migrate:dev (step-08-dev branch) or npm run db:migrate:step (step-08 branch).
0005 creates stockroom_connector, the role the Worker uses; then set its password with npm run db:connector-password:dev or :step.
Never edit a file that has run: add a new one. The D1 auth migrations stay in ../../migrations/.
