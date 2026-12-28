import pg from "pg";

// Copies the demo company's sample sales into your own company, so the
// account you sign in with sees data in Claude and ChatGPT.
//
//   npm run db:seed:dev -- <your company ID>    your dev branch
//   npm run db:seed:step -- <your company ID>   the step-05 branch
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

/** Run in this order, parents before children, so every foreign key finds its row. $1 is your company. */
export const COPY_STATEMENTS = [
	`INSERT INTO categories (org_id, category_id, name)
	 SELECT $1, category_id, name FROM categories WHERE org_id = 'demo'`,
	`INSERT INTO products (org_id, product_id, category_id, name, list_price)
	 SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = 'demo'`,
	`INSERT INTO customers (org_id, customer_id, name, email, city)
	 SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = 'demo'`,
	`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
	 SELECT $1, order_id, order_no, customer_id, order_date FROM orders WHERE org_id = 'demo'`,
	`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
	 SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'demo'`,
	// The flat sheet too, so compare_designs has both designs for your company.
	`INSERT INTO staging.flat_sales
	   (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
	 SELECT $1, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
	 FROM staging.flat_sales WHERE org_id = 'demo' ORDER BY row_no`,
];

/** True if the company already has rows, so a second run doesn't copy everything twice. */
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
			const { rows } = await client.query<{ has_data: boolean }>(HAS_DATA, [orgId]);
			if (rows[0]?.has_data) {
				await client.query("ROLLBACK");
				log(`Company ${orgId} already has sales data, so nothing was copied.`);
				return;
			}
			for (const sql of COPY_STATEMENTS) await client.query(sql, [orgId]);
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
