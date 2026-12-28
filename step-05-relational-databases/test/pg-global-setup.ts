import { dropTestDatabases } from "./pg-databases.ts";

// Runs in Node, once per test run. vitest.config.ts has already created the
// run's databases; the function returned here drops them when the run ends,
// whether the tests passed or not.
export default function setup() {
	return async () => {
		await dropTestDatabases();
	};
}
