import pg from "pg";

// Copies the demo company's sample sales into your own company, so the
// account you sign in with sees data in Claude and ChatGPT.
//
//   npm run db:seed:dev -- <your company ID>    your dev branch
//   npm run db:seed:step -- <your company ID>   the step-09 branch
//
// Your company ID is the companyId that the get_my_access tool shows once
// you have connected this step's server. It is a script you run, not a tool:
// no tool ever takes a company ID, because a tool's caller could type
// someone else's.
//
// The IDs stay the same, only org_id changes, which works because every key
// starts with org_id: (yours, customer 3) and (demo, customer 3) are two
// different rows.

export const DEMO_ORG_ID = "demo";

// Row-level security (db/migrations/0006) shows a statement only the rows of
// the company set for its transaction, and FORCE applies that to the tables'
// owner too. So one INSERT ... SELECT can't read the demo company's rows and
// write yours: it would see one company or the other. Instead, in one
// transaction:
//   1. with the demo company set, copy its rows into temporary tables, which
//      have no policies and are dropped at COMMIT;
//   2. with your company set, insert those rows as yours.
// (Neon's owner role also has BYPASSRLS, so on Neon it would see everything
// anyway. Setting the company keeps the script correct on any Postgres, and
// means it reads and writes exactly the rows it should.)

/** The same helper forTenant uses: the company for this transaction only. */
const SET_COMPANY = "SELECT set_config('app.tenant_id', $1, true)";

/** Step 1, with the demo company set. */
export const READ_DEMO = [
	"CREATE TEMP TABLE seed_categories ON COMMIT DROP AS SELECT category_id, name FROM categories WHERE org_id = 'demo'",
	"CREATE TEMP TABLE seed_products ON COMMIT DROP AS SELECT product_id, category_id, name, list_price, description, sku FROM products WHERE org_id = 'demo'",
	"CREATE TEMP TABLE seed_customers ON COMMIT DROP AS SELECT customer_id, name, email, city FROM customers WHERE org_id = 'demo'",
	"CREATE TEMP TABLE seed_orders ON COMMIT DROP AS SELECT order_id, order_no, customer_id, order_date FROM orders WHERE org_id = 'demo'",
	"CREATE TEMP TABLE seed_order_items ON COMMIT DROP AS SELECT order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'demo'",
	`CREATE TEMP TABLE seed_flat_sales ON COMMIT DROP AS
	 SELECT row_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
	 FROM staging.flat_sales WHERE org_id = 'demo'`,
];

/** Step 2, with your company set. Parents before children, so every foreign key finds its row. $1 is your company. */
export const WRITE_YOURS = [
	"INSERT INTO categories (org_id, category_id, name) SELECT $1, category_id, name FROM seed_categories",
	"INSERT INTO products (org_id, product_id, category_id, name, list_price, description, sku) SELECT $1, product_id, category_id, name, list_price, description, sku FROM seed_products",
	"INSERT INTO customers (org_id, customer_id, name, email, city) SELECT $1, customer_id, name, email, city FROM seed_customers",
	"INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) SELECT $1, order_id, order_no, customer_id, order_date FROM seed_orders",
	"INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM seed_order_items",
	// The flat sheet too, so compare_designs has both designs for your company.
	`INSERT INTO staging.flat_sales
	   (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
	 SELECT $1, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
	 FROM seed_flat_sales ORDER BY row_no`,
];

/** True if the company already has rows, so a second run doesn't copy everything twice. Run with your company set. */
export const HAS_DATA = `SELECT EXISTS (SELECT 1 FROM orders WHERE org_id = $1)
	OR EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1) AS has_data`;

export async function seedCompany(connectionString: string, orgId: string, log = console.log): Promise<void> {
	// The same rule as the org_id CHECK in the tables, with a clearer message.
	if (!/^[A-Za-z0-9_-]+$/.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID. Copy companyId from get_my_access.`);
	if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself. Give your own company ID.");

	const client = new pg.Client({ connectionString });
	client.on("error", (error) => console.error("Neon connection error:", error.message));
	await client.connect();
	try {
		// One transaction: the company gets all the sample data or none of it.
		await client.query("BEGIN");
		try {
			await client.query(SET_COMPANY, [orgId]);
			const { rows } = await client.query<{ has_data: boolean }>(HAS_DATA, [orgId]);
			if (rows[0]?.has_data) {
				await client.query("ROLLBACK");
				log(`Company ${orgId} already has sales data, so nothing was copied.`);
				return;
			}
			await client.query(SET_COMPANY, [DEMO_ORG_ID]);
			for (const sql of READ_DEMO) await client.query(sql);
			await client.query(SET_COMPANY, [orgId]);
			for (const sql of WRITE_YOURS) await client.query(sql, [orgId]);
			await client.query("COMMIT");
			log(`Copied the demo sales data into company ${orgId}.`);
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
	} finally {
		await client.end().catch(() => {});
	}
}

if (import.meta.main) {
	const url = process.env.DATABASE_URL;
	const orgId = process.argv[2];
	if (!url) {
		console.error("DATABASE_URL is empty. Paste your Neon branch's connection string into the file this npm script reads.");
		process.exit(1);
	}
	if (!orgId) {
		console.error("Give your company ID: npm run db:seed:dev -- <companyId from get_my_access>");
		process.exit(1);
	}
	try {
		await seedCompany(url, orgId);
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}
}
