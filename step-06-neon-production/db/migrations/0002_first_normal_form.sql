-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, and every row can be told apart by a
-- key. There are no lists in a cell and no repeating groups.
--
-- What breaks it in staging.flat_sales:
-- * product_name, category, unit_price and quantity hold lists on the four
--   crammed orders (SO-1027, SO-1066, SO-1133, SO-1202), such as
--   quantity = '10; 7; 4'. So those columns are text, and the database can't
--   check that a quantity is a number, let alone add them up.
-- * No business key identifies a row: row_no is only the spreadsheet's row
--   number, and one row may stand for one order line or for three.
--
-- The fix: split every list into one row per product, give each row a real
-- key, (org_id, order_no, line_no), and give each column its real type.
-- Nothing else changes yet: customer and product details still repeat.

CREATE TABLE staging.order_lines_1nf (
	org_id         text          NOT NULL,
	order_no       text          NOT NULL,
	-- The line's position in its order: 1, 2, 3.
	line_no        integer       NOT NULL,
	order_date     date          NOT NULL,
	customer_name  text          NOT NULL,
	customer_email text          NOT NULL,
	customer_city  text          NOT NULL,
	product_name   text          NOT NULL,
	category       text          NOT NULL,
	unit_price     numeric(10,2) NOT NULL,
	quantity       integer       NOT NULL,
	PRIMARY KEY (org_id, order_no, line_no)
);

INSERT INTO staging.order_lines_1nf
	(org_id, order_no, line_no, order_date, customer_name, customer_email, customer_city,
	 product_name, category, unit_price, quantity)
SELECT
	f.org_id,
	f.order_no,
	-- Number the lines of each order in the order they were typed: by
	-- spreadsheet row, then by position inside a crammed cell.
	row_number() OVER (PARTITION BY f.org_id, f.order_no ORDER BY f.row_no, item.position)::integer,
	f.order_date,
	f.customer_name,
	f.customer_email,
	f.customer_city,
	btrim(item.product_name),
	btrim(item.category),
	btrim(item.unit_price)::numeric(10,2),
	btrim(item.quantity)::integer
FROM staging.flat_sales AS f
-- unnest() with several arrays walks them side by side: the first product
-- with the first category, price and quantity, and so on. A plain row is a
-- list of one. If a crammed row's lists had different lengths, the short ones
-- would give NULL, NOT NULL would refuse the row, and the whole migration
-- would roll back rather than pair a product with the wrong price.
CROSS JOIN LATERAL unnest(
	string_to_array(f.product_name, ';'),
	string_to_array(f.category, ';'),
	string_to_array(f.unit_price, ';'),
	string_to_array(f.quantity, ';')
) WITH ORDINALITY AS item (product_name, category, unit_price, quantity, position);
