# Step 05 notes: Relational Databases and Normal Forms with Neon

Live server: https://learn-mcp-step-05.devmcp.workers.dev/mcp
Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

<in your own words: what this step added to the server, and the commands to run it>

## My decisions

<the choices you made, including anything Claude proposed that you changed, refused or fixed, and why>

Decision to confirm with the client: the flat sheet gives **Al-Madina Grocers** two cities (Islamabad on 35 order lines until September, Rawalpindi on 11 from October). A customer can have only one city, so migration 0004 keeps the one on most of its orders, Islamabad. That is a business decision, not a technical one.

## The flat sheet and its anomalies

`db/migrations/0001_staging_flat_sales.sql` loads the client's spreadsheet as it is: `staging.flat_sales`, 474 rows for 240 orders in 2026, one row per order line, with the customer's name, email and city and the product's name, category and price typed again on every row. Four orders (SO-1027, SO-1066, SO-1133, SO-1202) put all their products in one row, such as quantity `10; 7; 4`.

`db/anomalies.sql` shows the three anomalies with queries (every change is rolled back):

| Anomaly | What happens in the flat sheet |
|---|---|
| Update | One fact lives on many rows, so a change must reach every copy. Al-Madina Grocers already has two cities; changing Karachi Foods' email on one order gives it two emails. |
| Insert | A fact can't be stored until something unrelated exists. A new product nobody has bought yet only fits as a row with blank order fields, which every report then has to skip. |
| Delete | Deleting one fact deletes another. Cancelling SO-1052 deletes the only sale of sheer khurma mix, and with it the product, its price and the Seasonal category. |

## Normalization, one form at a time

Each form is one migration, so each step can be read, run and checked on its own. The totals don't change on the way: revenue is Rs 5,335,718 and 2,992 units in the 1NF lines, the 2NF lines and `order_items`.

### First normal form (0002)

**The rule.** Every cell holds one value, and a key tells every row apart.

**What breaks it.** `product_name`, `category`, `unit_price` and `quantity` hold lists on the four crammed orders, so they have to be text, and Postgres can't check or add up a quantity like `10; 7; 4`. And no business key identifies a row: `row_no` is only the sheet's row number, and one row may stand for one line or three.

**The fix.** `staging.order_lines_1nf`: every list is split into one row per product (474 rows become 480), with the key `(org_id, order_no, line_no)` and real types (`numeric(10,2)` for the price, `integer` for the quantity). If a crammed row's lists had different lengths, `NOT NULL` would refuse it and the migration would roll back instead of pairing a product with the wrong price.

### Second normal form (0003)

**The rule.** In 1NF, and every column that isn't part of the key depends on the whole key, not on part of it.

**What breaks it.** The key of `order_lines_1nf` is `(org_id, order_no, line_no)`, but `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `(org_id, order_no)`: they are facts about the order, repeated on each of its lines. `product_name`, `category`, `unit_price` and `quantity` do depend on the whole key, because they say what was sold on that line.

**The fix.** `staging.orders_2nf`, keyed by `(org_id, order_no)`, holds the order's facts once (240 rows), and `staging.order_lines_2nf` keeps only the line's facts, with a foreign key back to its order. If two lines of one order disagreed about its date or customer, the primary key would refuse the second version and the migration would stop.

### Third normal form (0004)

**The rule.** In 2NF, and no column depends on another column that isn't the key. Each fact is stored once, in the table it describes.

**What breaks it.** In `orders_2nf`, `customer_email` and `customer_city` depend on the customer, not on the order: that is how Al-Madina came to have two cities. In `order_lines_2nf`, `category` depends on `product_name`, not on the line. And a category's name is a fact of its own, so renaming one should touch one row.

**The fix.** The five tables the server reads from now on, in the `public` schema: `customers` (12), `categories` (7), `products` (11), `orders` (240) and `order_items` (480). Orders point at customers, products at categories, and order items at orders and products, all by key.

### The copy we keep on purpose: `order_items.unit_price`

`products.list_price` is today's catalogue price; `order_items.unit_price` is the price this customer paid on that day. They look like the same fact, and 3NF would say to look the price up in `products`, but they are different facts. Prices went up 8 percent on 1 July: basmati rice sold at Rs 1,450 in January and lists at Rs 1,566 now. If order lines looked the price up, January's invoices and last year's revenue would change every time the catalogue does. So the price is copied onto the line when the sale is made, and never updated.

### The company in every key (book lesson 19.7)

Every table has `org_id`, the company from the sign-in database, as the first column of its primary key, for example `orders (org_id, order_id)`, and every foreign key includes it, for example `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. So an order can only point at a customer of the same company: Postgres refused an order of the demo company that named another company's customer. Uniqueness is per company too: `UNIQUE (org_id, email)` lets two companies both sell to the same shop.

The other constraints: `NOT NULL` on every column; `CHECK` that names aren't blank, emails look like emails, `order_no` looks like `SO-1234`, quantities are above zero, prices aren't negative and `org_id` looks like a company ID; `UNIQUE` on a company's category names, product names, customer emails and order numbers. A product that has been sold can't be deleted, and deleting an order deletes its lines.

### Sample data and your company

The migrations load the sample data into the demo company (`org_id = 'demo'`). To see it from your own account, connect this step's server, call `get_my_access` to get your `companyId`, then run `npm run db:seed:dev -- <companyId>` (or `db:seed:step` for the step-05 branch). It copies every demo row into your company in one transaction, keeping the same IDs (only `org_id` changes), and does nothing if your company already has data.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold on"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE per company"
    }
    products {
        text org_id PK, FK
        bigint product_id PK
        bigint category_id FK
        text name "UNIQUE per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK, FK
        bigint order_id PK
        text order_no "UNIQUE per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        bigint order_id PK, FK
        integer line_no PK
        bigint product_id FK
        integer quantity "above zero"
        numeric unit_price "copy on purpose"
    }
```

## Practice

Practice:   (its working, given before you saw the key)

## Reflection

- What I learned:build experience
- What was hard, and how I got past it: its hard part is neon conncetion is diffcult and all good
- What I will learn next on my own: how to build the step for mcp
