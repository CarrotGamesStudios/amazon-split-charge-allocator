# CSV Import & Reconciliation Specifications

Technical specification for `amazon-split-charge-allocator` v0.1.0 (MIT, CarrotGamesStudios LLC).

- Canonical HTML specification: [https://carrotgamesstudios.github.io/amazon-split-charge-allocator/](https://carrotgamesstudios.github.io/amazon-split-charge-allocator/)
- Source repository: [https://github.com/CarrotGamesStudios/amazon-split-charge-allocator](https://github.com/CarrotGamesStudios/amazon-split-charge-allocator)
- Interactive browser tools & guides:
  - [Split-charge calculator](https://receiptzip.app/split-charge-calculator)
  - [ReceiptZip interactive demo](https://receiptzip.app/demo)
  - [Amazon to QuickBooks Online guide](https://receiptzip.app/amazon-to-quickbooks-online)
  - [Accountant & CPA overview](https://receiptzip.app/for-accountants)

---

## 1. Integer-Cent Money Invariants

All amounts in this specification are stored and calculated as signed integer minor units (`*Cents`, validated with `Number.isSafeInteger`). Floating-point arithmetic is never used for monetary sums, discounts, taxes, or splits.

For every allocated line item:

```text
netAmountCents   = grossAmountCents - couponDiscountCents
totalAmountCents = netAmountCents + taxAmountCents
```

For every reconciled shipment receipt:

```text
subtotalCents       = sum(item.grossAmountCents)
couponDiscountCents = sum(item.couponDiscountCents)
netSubtotalCents    = sum(item.netAmountCents)
taxAmountCents      = sum(item.taxAmountCents)
chargeAmountCents   = sum(item.totalAmountCents) = shipmentChargesCents[i]
```

Sign conventions:

- Purchase orders: `grossAmountCents >= 0`, `couponDiscountCents >= 0`, `taxAmountCents >= 0`.
- Refund orders: `grossAmountCents <= 0`, `couponDiscountCents <= 0` (coupon reversals normalized non-positive), `taxAmountCents <= 0`.
- Gift cards reduce `netAmountCents` (via `couponDiscountCents`) without reducing `taxAmountCents`, preserving the exact bank charge total on every receipt.

---

## 2. Hamilton Largest-Remainder Allocation

Given an integer total `T` and integer weights `w_0, w_1, ..., w_{n-1}` with sum `W = sum(|w_i|)` (computed with exact `BigInt` arithmetic so intermediate products never overflow `Number.MAX_SAFE_INTEGER`):

1. If `n === 0`, return `[]`. If `T === 0`, return `n` zeros.
2. If all weights are `0`, substitute uniform weights `w_i = 1`.
3. For each non-zero weight bucket `i`, compute the integer quotient `q_i = floor(|T| * |w_i| / W)` and exact remainder `r_i = (|T| * |w_i|) mod W`. Zero-weight buckets receive `q_i = 0` and remainder marker `-1` so they never absorb leftover cents.
4. Let `L = |T| - sum(q_i)`. Sort eligible buckets by `r_i` descending, breaking exact remainder ties by **ascending index `i`**.
5. Add `1` cent to the first `L` buckets in that order.
6. For uniform-sign weights, restore the sign of `T` (normalizing `-0` to `0`), ensuring `allocateProportionalCents(-T, W)` equals the element-wise negation of `allocateProportionalCents(T, W)`.
7. For mixed-sign weights, use Euclidean division with non-negative remainders (`r_i >= 0`) and ascending-index tie-break so `sum(result) === T` holds strictly.

### Worked Rounding & Tie-Break Examples

| Scenario | Total (`T`) | Weights (`W`) | Quotients (`floor`) | Exact Remainders | Output (`cents`) | Sum |
| --- | ---: | --- | --- | --- | --- | ---: |
| Equal split: 3 x $10.00, $1.00 coupon | `100` | `[1000, 1000, 1000]` | `[33, 33, 33]` | `[1000/3000, 1000/3000, 1000/3000]` | `[34, 33, 33]` | `100` |
| Unequal split: $12.00 + $8.00, $1.01 coupon | `101` | `[1200, 800]` | `[60, 40]` | `[1200/2000, 800/2000]` | `[61, 40]` | `101` |
| Index tie-break: $1.00 + $3.00, $0.02 total | `2` | `[100, 300]` | `[0, 1]` | `[200/400, 200/400]` | `[1, 1]` | `2` |
| Negative symmetry: refund -$1.00 across 3 x $10.00 | `-100` | `[1000, 1000, 1000]` | `[-33, -33, -33]` | `[1000/3000, 1000/3000, 1000/3000]` | `[-34, -33, -33]` | `-100` |

Note on the third row (`[100, 300]`, total `2`): index `0` and index `1` tie with remainder `200/400` (`0.50` cent). Because ties break strictly by ascending index rather than larger weight, index `0` receives the extra cent (`[1, 1]`).

---

## 3. Golden Worked Example: One Order, Three Card Charges

Fictional Amazon US order `114-8829104-7712301`, placed `2026-08-05`, currency `USD`, Card `4819`.

- Order subtotal: `$1,176.81` (`117681` cents)
- Order coupon: `$0.00` (`0` cents)
- Order sales tax: `$118.69` (`11869` cents)
- Total charged: `$1,295.50` (`129550` cents)

### Step A: Order-Level Proportional Tax Estimate

Allocating `11869` cents across `[59999, 16499, 15900, 3583, 21700]` (sum `117681`):

| Index | Shipment | ASIN | Item | Gross | Floor Tax | Remainder (`/117681`) | Estimated Tax | Estimated Total |
| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 0 | `-S1` | `B0BMN65363` | Synology 4-Bay DiskStation DS923+ NAS Server | `$599.99` | `6051` | `40400` | `$60.51` | `$660.50` |
| 1 | `-S1` | `B0BHJJ9Y77` | Samsung 990 PRO 2TB NVMe M.2 Cache SSD | `$164.99` | `1664` | `5447` | `$16.64` | `$181.63` |
| 2 | `-S2` | `B094D4H9R5` | Ubiquiti UniFi Lite 8-Port PoE+ Managed Switch | `$159.00` | `1603` | `74457` | `$16.04` | `$175.04` |
| 3 | `-S2` | `B085M9G331` | Cable Matters Cat6 Snagless Ethernet Patch Cables 10-Pack | `$35.83` | `361` | `43786` | `$3.61` | `$39.44` |
| 4 | `-S3` | `B06VY6FXMM` | APC Back-UPS Pro 1500VA Sinewave Battery Backup | `$217.00` | `2188` | `71272` | `$21.89` | `$238.89` |

Two leftover cents go to indices `2` (`74457`) and `4` (`71272`). Comparing estimated shipment sums against real bank charges:

- Shipment 1 (`-S1`): estimate `$842.13` vs charge `$842.10` (`+$0.03` delta, within `<= 5` cents tolerance)
- Shipment 2 (`-S2`): estimate `$214.48` vs charge `$214.50` (`-$0.02` delta, within `<= 5` cents tolerance)
- Shipment 3 (`-S3`): estimate `$238.89` vs charge `$238.90` (`-$0.01` delta, within `<= 5` cents tolerance)

Both the `shipment_index` strategy (using shipment hints) and the `subset_sum` strategy (partitioning without hints) identify the same three shipment groups.

### Step B: Exact Per-Shipment Tax Reconciliation

Each shipment's tax is set to `chargeAmountCents - shipmentNetSubtotalCents` and re-allocated across its taxable items with `allocateProportionalCents`:

| Split | Charge Date | Card | Document ID | Line Item | Gross (`cents`) | Reconciled Tax (`cents`) | Line Total (`cents`) |
| --- | --- | --- | --- | --- | ---: | ---: | ---: |
| `1/3` | `2026-08-06` | `4819` | `114-8829104-7712301-S1` | Synology 4-Bay DiskStation DS923+ NAS Server (`B0BMN65363`) | `59999` | `6049` | `66048` |
| `1/3` | `2026-08-06` | `4819` | `114-8829104-7712301-S1` | Samsung 990 PRO 2TB NVMe M.2 Cache SSD (`B0BHJJ9Y77`) | `16499` | `1663` | `18162` |
| **S1 Total** | `2026-08-06` | `4819` | `114-8829104-7712301-S1` | 2 items | **`76498`** | **`7712`** | **`84210`** |
| `2/3` | `2026-08-08` | `4819` | `114-8829104-7712301-S2` | Ubiquiti UniFi Lite 8-Port PoE+ Managed Switch (`B094D4H9R5`) | `15900` | `1605` | `17505` |
| `2/3` | `2026-08-08` | `4819` | `114-8829104-7712301-S2` | Cable Matters Cat6 Snagless Ethernet Patch Cables 10-Pack (`B085M9G331`) | `3583` | `362` | `3945` |
| **S2 Total** | `2026-08-08` | `4819` | `114-8829104-7712301-S2` | 2 items | **`19483`** | **`1967`** | **`21450`** |
| `3/3` | `2026-08-11` | `4819` | `114-8829104-7712301-S3` | APC Back-UPS Pro 1500VA Sinewave Battery Backup (`B06VY6FXMM`) | `21700` | `2190` | `23890` |
| **S3 Total** | `2026-08-11` | `4819` | `114-8829104-7712301-S3` | 1 item | **`21700`** | **`2190`** | **`23890`** |
| **Order Proof** | `2026-08-05` | `4819` | `114-8829104-7712301` | `84210 + 21450 + 23890 = 129550` (`7712 + 1967 + 2190 = 11869`) | **`117681`** | **`11869`** | **`129550`** |

Shipment 1 tax split: `7712 * 59999 / 76498 = 6048` rem `52384` (bumped to `6049`); `7712 * 16499 / 76498 = 1663` rem `24114`.
Shipment 2 tax split: `1967 * 15900 / 19483 = 1605` rem `5085`; `1967 * 3583 / 19483 = 361` rem `14398` (bumped to `362`).

---

## 4. QuickBooks Online Bank CSV

QuickBooks Online accepts either a 3-column or 4-column bank feed CSV. Delimiter is comma (`,`). One upload file must map to **one card account and one currency** because each QuickBooks bank account represents a single card in a single currency.

### 4.1 QuickBooks Online 3-Column Format

| Position | Header | Required | Format & Rules |
| ---: | --- | --- | --- |
| 1 | `Date` | Yes | Consistent format across all rows (`MM/DD/YYYY`, `DD/MM/YYYY`, or `YYYY-MM-DD`). Do not mix ISO and slash formats or contradict day/month positions. |
| 2 | `Description` | Yes | Transaction payee and memo text. Include card tag (for example `Card 4819`). Avoid leading `=`, `+`, `-`, or `@` to prevent spreadsheet formula injection. |
| 3 | `Amount` | Yes | Pure ASCII decimal with at most 2 decimal places, no currency symbol or thousands separator. Expenses are negative (`-842.10`); refunds are positive (`42.10`). |

Example rows (order `114-8829104-7712301`, Card `4819`):

```csv
Date,Description,Amount
08/06/2026,Amazon 114-8829104-7712301-S1 (Card 4819),-842.10
08/08/2026,Amazon 114-8829104-7712301-S2 (Card 4819),-214.50
08/11/2026,Amazon 114-8829104-7712301-S3 (Card 4819),-238.90
```

### 4.2 QuickBooks Online 4-Column Format

| Position | Header | Required | Format & Rules |
| ---: | --- | --- | --- |
| 1 | `Date` | Yes | Consistent format across all rows (`MM/DD/YYYY`, `DD/MM/YYYY`, or `YYYY-MM-DD`). |
| 2 | `Description` | Yes | Transaction payee and memo text. Single `Card <last4>` account per file (for example `Card 4819`). |
| 3 | `Credit` | Conditional | Refund or inflow amount (positive ASCII decimal, max 2 decimals). Leave strictly empty `""` on expense rows, never `"0.00"`. |
| 4 | `Debit` | Conditional | Expense or outflow amount (positive ASCII decimal, max 2 decimals). Leave strictly empty `""` on refund rows, never `"0.00"`. |

Example rows:

```csv
Date,Description,Credit,Debit
08/06/2026,Amazon 114-8829104-7712301-S1 (Card 4819),,842.10
08/08/2026,Amazon 114-8829104-7712301-S2 (Card 4819),,214.50
08/11/2026,Amazon 114-8829104-7712301-S3 (Card 4819),,238.90
```

### 4.3 Validator Rules (`validateQuickBooksBankCsv`)

- Headers must match `QBO_3COL_HEADERS` or `QBO_4COL_HEADERS` exactly (and match `expectedMode` when provided).
- Mixed `Card <last4>` tags (4-digit card suffixes) inside a single file fail with `QBO_MIXED_CARD_ACCOUNTS` (override with `requireSingleCard: false`).
- In 4-column mode, every row must populate strictly one of `Credit` or `Debit`; populating both, leaving both empty, or placing `"0.00"` in the unused cell is an error.
- Unescaped `Description` values starting with `=`, `+`, `-`, or `@` emit a formula-injection warning.
- Optional `expectedTotalCents` checks exact sum reconciliation (`Amount` in 3-col; `Credit - Debit` in 4-col).

---

## 5. Xero Direct Bills CSV (13 Columns)

Delimiter is comma (`,`). Required columns must retain their exact leading `*` asterisk.

| Position | Exact Header | Required | Format & Rules |
| ---: | --- | --- | --- |
| 1 | `*ContactName` | Yes | Consistent across all rows sharing an `*InvoiceNumber`. |
| 2 | `*InvoiceNumber` | Yes | Unique per shipment receipt (for example `114-8829104-7712301-S1`). Never split across chunk files. |
| 3 | `*InvoiceDate` | Yes | Consistent across all rows of the invoice. |
| 4 | `*DueDate` | Yes | Consistent across all rows of the invoice. |
| 5 | `InventoryItemCode` | No | Optional item SKU or ASIN. |
| 6 | `*Description` | Yes | Line description. If a fractional quantity or indivisible net total is collapsed, record the original quantity here. |
| 7 | `*Quantity` | Yes | Positive decimal. Use `1` when original quantity does not divide net line cents evenly. |
| 8 | `*UnitAmount` | Yes | Net unit price **after** coupons (max 2 decimal places). `Quantity * UnitAmount` must produce exact integer cents with zero sub-cent drift. |
| 9 | `Discount` | No | Leave blank when `*UnitAmount` is already net after coupons. Non-empty values trigger `XERO_DISCOUNT_DOUBLE_DEDUCTION_RISK`. |
| 10 | `*AccountCode` | Yes | Chart-of-accounts expense code. |
| 11 | `*TaxType` | Yes | Xero tax rate name. |
| 12 | `TaxAmount` | No | Allocated line tax amount (decimal, max 2 decimals). |
| 13 | `Currency` | No | ISO 4217 currency code (`USD`, `EUR`, `GBP`, etc.), consistent within each `*InvoiceNumber`. |

### 5.1 Chunking & Precision Rules

- **500-row cap**: Maximum `500` data rows per CSV file (`XERO_CHUNK_ROW_LIMIT_EXCEEDED`).
- **Invoice-atomic chunking**: Every line belonging to the same `*InvoiceNumber` must stay in the same CSV file. Splitting one bill across chunks fails with `XERO_SPLIT_INVOICE_ACROSS_CHUNKS`.
- **Net unit amount**: `*UnitAmount` carries the post-coupon net price and `Discount` stays blank so coupons are never deducted twice.
- **Indivisible net totals**: When `netAmountCents / quantity` leaves a fractional cent (or quantity itself is fractional), emit `*Quantity = 1`, set `*UnitAmount` to the full line net amount, and preserve the original quantity inside `*Description`. This prevents `XERO_SUBCENT_LINE_DRIFT`.

Example rows (order `114-8829104-7712301`):

```csv
*ContactName,*InvoiceNumber,*InvoiceDate,*DueDate,InventoryItemCode,*Description,*Quantity,*UnitAmount,Discount,*AccountCode,*TaxType,TaxAmount,Currency
Amazon US,114-8829104-7712301-S1,2026-08-06,2026-08-06,B0BMN65363,Synology 4-Bay DiskStation DS923+ NAS Server,1,599.99,,429,Tax on Purchases,60.49,USD
Amazon US,114-8829104-7712301-S1,2026-08-06,2026-08-06,B0BHJJ9Y77,Samsung 990 PRO 2TB NVMe M.2 Cache SSD,1,164.99,,429,Tax on Purchases,16.63,USD
Amazon US,114-8829104-7712301-S2,2026-08-08,2026-08-08,B094D4H9R5,Ubiquiti UniFi Lite 8-Port PoE+ Managed Switch,1,159.00,,429,Tax on Purchases,16.05,USD
Amazon US,114-8829104-7712301-S2,2026-08-08,2026-08-08,B085M9G331,Cable Matters Cat6 Snagless Ethernet Patch Cables 10-Pack,1,35.83,,429,Tax on Purchases,3.62,USD
Amazon US,114-8829104-7712301-S3,2026-08-11,2026-08-11,B06VY6FXMM,APC Back-UPS Pro 1500VA Sinewave Battery Backup,1,217.00,,429,Tax on Purchases,21.90,USD
```

---

## 6. DATEV EXTF Buchungsstapel v700/21/v13

Semicolon-delimited (`;`), CRLF line endings (`\r\n`), encoded as Windows-1252 or UTF-8.

### 6.1 Line 1 Header (31 Semicolon-Delimited Fields)

Key validated positions (1-indexed):

| Field (1-based) | Example Value | Meaning |
| ---: | --- | --- |
| 1 | `"EXTF"` | Format identifier (must be `"EXTF"`). |
| 2 | `700` | Header format version (`700`). |
| 3 | `21` | Data category (`21` = Buchungsstapel). |
| 4 | `"Buchungsstapel"` | Category name. |
| 5 | `13` | Format version of the data category (`13`). |
| 6 | `20260812120000000` | Creation timestamp (`YYYYMMDDHHMMSSmmm`). |
| 8 | `"RE"` | Origin indicator (`RE`). |
| 11 | `1001` | Consultant number (`Beraternummer`, numeric). |
| 12 | `10001` | Client number (`Mandantennummer`, numeric). |
| 13 | `20260101` | Fiscal year start (`WJ-Beginn`, `YYYYMMDD`). |
| 14 | `4` | Account length (`Sachkontenlänge`). |
| 15 | `20260806` | Posting period start (`Datum von`, `YYYYMMDD`). |
| 16 | `20260811` | Posting period end (`Datum bis`, `YYYYMMDD`). |
| 19 | `1` | Accounting type (`Buchungstyp`: `1` = Finanzbuchführung). |
| 22 | `"EUR"` | Batch currency code. |
| 27 | `"03"` or `"04"` | Chart of accounts (`SKR03` = `"03"`, `SKR04` = `"04"`; 0-based index `26`). |

Total field count on Line 1 must be strictly `31`.

### 6.2 Line 2 Columns (20 Headers)

| Position | Exact Header | Format & Rules |
| ---: | --- | --- |
| 1 | `Umsatz (ohne Soll/Haben-Kz)` | Unsigned comma-decimal amount matching `^\d+,\d{2}$` and strictly `> 0` (for example `842,10`). |
| 2 | `Soll/Haben-Kz` | `S` for debit expense, `H` for credit refund. |
| 3 | `WKZ Umsatz` | 3-letter uppercase ISO currency code (`EUR`, `USD`, etc.). |
| 4 | `Kurs` | Exchange rate (optional). |
| 5 | `Basis-Umsatz` | Base currency amount (optional). |
| 6 | `WKZ Basis-Umsatz` | Base currency code (optional). |
| 7 | `Konto` | Numeric expense account number (SKR03 or SKR04). |
| 8 | `Gegenkonto (ohne BU-Schlüssel)` | Numeric offsetting payment/clearing account. |
| 9 | `BU-Schlüssel` | Tax key (optional). |
| 10 | `Belegdatum` | 4-digit valid `DDMM` (for example `0608` for August 6). |
| 11 | `Belegfeld 1` | Document reference (for example `114-8829104-7712301-S1`). |
| 12 | `Belegfeld 2` | Secondary document reference (optional). |
| 13 | `Skonto` | Cash discount (optional). |
| 14 | `Buchungstext` | Posting text, strictly `<= 60` characters. |
| 15 | `Postensperre` | Posting lock flag (optional). |
| 16 | `Diverse Adressnummer` | Miscellaneous address number (optional). |
| 17 | `Geschäftspartnerbank` | Partner bank index (optional). |
| 18 | `Sachverhalt` | Business transaction context (optional). |
| 19 | `Zinssperre` | Interest lock flag (optional). |
| 20 | `Beleglink` | Companion PDF relative path or filename. |

### 6.3 SKR03 / SKR04 Account Mapping Table

| Tax Category | SKR03 | SKR04 |
| --- | :---: | :---: |
| Office Expense | `4930` | `6815` |
| Supplies | `4980` | `6800` |
| Computer & Hardware | `4985` | `6845` |
| Meals (50%) | `4650` | `6640` |
| Fuel & Travel | `4530` | `6530` |
| Shipping & Postage | `4910` | `6805` |
| Inventory / COGS | `3400` | `5400` |
| General Business Expense | `4980` | `6800` |

---

## 7. Itemized Schedule C CSV (`CPA_Itemized_ScheduleC.csv`, 20 Columns)

Delimiter is comma (`,`). Provides one row per allocated line item so a CPA can audit every shipment back to the bank charge and companion summary PDF.

| Position | Exact Header | Format & Rules |
| ---: | --- | --- |
| 1 | `ChargeDate` | ISO date `YYYY-MM-DD` when the card was charged. |
| 2 | `OrderDate` | ISO date `YYYY-MM-DD` when the order was placed. |
| 3 | `Vendor` | Merchant label (for example `Amazon`). |
| 4 | `Channel` | Purchase channel (for example `Online`). |
| 5 | `Marketplace` | Store region code (for example `US`). |
| 6 | `Currency` | ISO 4217 currency code (`USD`, `EUR`, `GBP`, etc.). |
| 7 | `CardLast4` | Last 4 digits of payment card (`4819`). |
| 8 | `DocumentId` | Unique shipment receipt ID (`114-8829104-7712301-S1`). |
| 9 | `SplitPart` | Fraction formatted as `k/n` matching `^([1-9]\d*)/([1-9]\d*)$` with `k <= n`. |
| 10 | `ReconciliationStatus` | Reconciliation state (for example `reconciled`). |
| 11 | `ItemSKU` | Item ASIN or SKU. |
| 12 | `ItemDescription` | Item title. |
| 13 | `Quantity` | Item quantity. |
| 14 | `ItemGross` | Line gross decimal amount (max 2 decimals). |
| 15 | `CouponDiscount` | Allocated coupon discount (and gift card offset when applicable). |
| 16 | `ItemNet` | Must equal `ItemGross - CouponDiscount` in exact integer cents. |
| 17 | `AllocatedTax` | Allocated line tax amount. |
| 18 | `LineTotal` | Must equal `ItemNet + AllocatedTax` in exact integer cents. |
| 19 | `SuggestedTaxCategory` | Suggested tax expense category. |
| 20 | `PdfFilename` | Filename of the companion order-data summary PDF. |

Per-`DocumentId` reconciliation rule: `sum(LineTotal)` across all rows sharing a `DocumentId` equals the exact card charge in cents (optionally verified via `expectedTotalCentsByDocument`).

---

## 8. Attribution & Independence Notice

`amazon-split-charge-allocator` is the open-source MIT integer-cent allocation and CSV validation core published by CarrotGamesStudios LLC. [ReceiptZip](https://receiptzip.app/demo) is a separate local browser extension (Chrome, Edge, Firefox, and Safari on iPhone and iPad) built by CarrotGamesStudios LLC that uses the same integer-cent math to run entirely inside your signed-in browser tab. PDFs generated by ReceiptZip are order-data summaries, not official seller invoices.

Both `amazon-split-charge-allocator` and ReceiptZip are independent of Amazon, Intuit (QuickBooks Online), Xero, and DATEV.
