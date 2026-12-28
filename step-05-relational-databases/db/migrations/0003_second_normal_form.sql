-- 0003: second normal form (2NF).
--
-- The rule: the table is in 1NF, and in a table whose key has several
-- columns, every other column depends on the whole key, not on part of it.
--
-- What breaks it in staging.order_lines_1nf, whose key is
-- (org_id, order_no, line_no):
-- * order_date, customer_name, customer_email and customer_city depend only
--   on (org_id, order_no). They are facts about the order, so every line of
--   a three-line order repeats them, and the lines could disagree.
-- * product_name, category, unit_price and quantity do depend on the whole
--   key: they say what was sold on that line. They stay with the line.
--
-- The fix: move the order's facts into a table keyed by the order, and keep
-- only the line's facts on the line, with a foreign key back to its order.

CREATE TABLE staging.orders_2nf (
	org_id         text NOT NULL,
	order_no       text NOT NULL,
	order_date     date NOT NULL,
	customer_name  text NOT NULL,
	customer_email text NOT NULL,
	customer_city  text NOT NULL,
	PRIMARY KEY (org_id, order_no)
);

CREATE TABLE staging.order_lines_2nf (
	org_id       text          NOT NULL,
	order_no     text          NOT NULL,
	line_no      integer       NOT NULL,
	product_name text          NOT NULL,
	category     text          NOT NULL,
	unit_price   numeric(10,2) NOT NULL,
	quantity     integer       NOT NULL,
	PRIMARY KEY (org_id, order_no, line_no),
	FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no)
);

-- One row per order. If two lines of the same order disagreed about its date
-- or customer, DISTINCT would keep both versions, the primary key would refuse
-- the second, and the migration would stop: a contradiction is reported, not
-- silently resolved.
INSERT INTO staging.orders_2nf (org_id, order_no, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.order_lines_1nf;

INSERT INTO staging.order_lines_2nf (org_id, order_no, line_no, product_name, category, unit_price, quantity)
SELECT org_id, order_no, line_no, product_name, category, unit_price, quantity
FROM staging.order_lines_1nf;
