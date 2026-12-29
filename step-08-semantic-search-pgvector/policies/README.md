# Sales policies (sample data)

Short sales policies for two fictional Stockroom customers, loaded with `npm run embed`:

- `indus-wholesale/`: Indus Wholesale, a Karachi distributor that sells to shops in cartons. A salesperson may give up to **10%** off.
- `margalla-mart/`: Margalla Mart, an Islamabad retailer with three stores. A salesperson may give up to **5%** off.

Each file is one document: a title line (`# Title`), then numbered rules (`1. ...`). The file name is the document's ID, so `discounts.md` is `discounts`. `npm run embed` makes one passage per rule, and a citation names the title and the rule's number, such as "Discounts, line 2".

A wrapped line belongs to the rule above it. Text outside a rule is refused, because no search could cite it.
