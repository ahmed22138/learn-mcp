-- The three anomalies of the flat sales sheet (staging.flat_sales, from
-- migration 0001). Run the whole file in the Neon SQL editor on your dev
-- branch, or one block at a time. Every change is made inside
-- BEGIN ... ROLLBACK, so running it leaves the data exactly as it was.
-- This is not a migration: it lives outside db/migrations/ and never runs
-- automatically.


-- 1. UPDATE ANOMALY: one fact is stored on many rows, so changing it means
--    changing every copy, and missing one leaves the data contradicting itself.

-- 1a. It has already happened. Al-Madina Grocers is one shop, but from October
--     someone typed its city as Rawalpindi. Which city is right? The sheet
--     can't say.
SELECT customer_name, customer_city, count(*) AS order_lines,
       min(order_date) AS first_seen, max(order_date) AS last_seen
FROM staging.flat_sales
WHERE customer_name = 'Al-Madina Grocers'
GROUP BY customer_name, customer_city
ORDER BY first_seen;

-- 1b. Make it happen. Karachi Foods changes its buying email, and the clerk
--     updates the order in front of them, as anyone would in a spreadsheet.
BEGIN;
UPDATE staging.flat_sales
SET customer_email = 'purchasing@karachifoods.pk'
WHERE order_no = (SELECT max(order_no) FROM staging.flat_sales WHERE customer_name = 'Karachi Foods');

-- Now one customer has two emails. A reminder sent "to Karachi Foods" goes
-- to whichever row a query happens to read first.
SELECT customer_email, count(*) AS order_lines
FROM staging.flat_sales
WHERE customer_name = 'Karachi Foods'
GROUP BY customer_email;
ROLLBACK;


-- 2. INSERT ANOMALY: a fact can't be stored until something unrelated exists.
--    The client starts stocking Himalayan pink salt at Rs 180, but nobody has
--    bought it yet. The sheet has rows only for order lines, so there is no
--    proper place for the product. (The same goes for a new shop that hasn't
--    ordered yet.)
BEGIN;
-- The only way in is a row with the order columns left blank.
INSERT INTO staging.flat_sales (org_id, product_name, category, unit_price)
VALUES ('demo', 'Himalayan pink salt 800 g', 'Spices', '180.00');

-- That fake row now counts as an order line, and every report has to
-- remember to skip it: the sheet says it has more lines than were sold,
-- and Spices looks busier than it was.
SELECT count(*) AS rows_in_sheet,
       count(order_no) AS real_order_lines,
       count(*) FILTER (WHERE category = 'Spices') AS spices_rows,
       count(*) FILTER (WHERE category = 'Spices' AND order_no IS NOT NULL) AS spices_lines_sold
FROM staging.flat_sales;
ROLLBACK;


-- 3. DELETE ANOMALY: deleting one fact deletes another along with it.
--    Sheer khurma mix was stocked for Eid and sold once, on order SO-1052.

-- Before: the sheet knows the product, its category and its price.
SELECT order_no, product_name, category, unit_price
FROM staging.flat_sales
WHERE product_name = 'Sheer khurma mix 1 kg';

BEGIN;
-- Faisal Town Superstore cancels SO-1052, so its lines are deleted.
DELETE FROM staging.flat_sales WHERE order_no = 'SO-1052';

-- After: the product, its price and the whole Seasonal category are gone.
-- Cancelling a sale has deleted part of the catalogue.
SELECT
	(SELECT count(*) FROM staging.flat_sales WHERE product_name = 'Sheer khurma mix 1 kg') AS sheer_khurma_rows,
	(SELECT count(*) FROM staging.flat_sales WHERE category = 'Seasonal') AS seasonal_rows;
ROLLBACK;
