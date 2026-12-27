# amazon-split-charge-allocator

**How do you match Amazon split shipment charges in QuickBooks Online?** Record one entry per card charge, not one per order. Amazon.com charges each shipment when it ships, so a $1,295.50 order can post as $842.10, $214.50 and $238.90.

1. Open [Amazon Your Transactions](https://www.amazon.com/cpe/yourpayments/transactions) and find the payments that share the order number.
2. Work out which items belong to each charge, then split the order's coupon and sales tax across them so each group adds up to its charge.
3. In QuickBooks Online, match each charge in the bank feed and attach the receipt for that shipment. Import a CSV row only if the charge is missing.

You can do this by hand for free with Amazon's own page. This MIT library does the math of step 2 in code. [ReceiptZip](https://receiptzip.app/), our browser extension, does steps 1 and 2 in your signed-in Amazon tab and exports one PDF and one QuickBooks Online CSV row per charge. Exports of the 10 newest receipts are free in Chrome, Edge and Firefox. Full walkthrough: [Amazon purchases in QuickBooks Online](https://receiptzip.app/amazon-to-quickbooks-online).

## What is in this repository

Deterministic integer-cent Hamilton largest-remainder allocator for split Amazon card charges and strict CSV validators for **QuickBooks Online**, **Xero Direct Bills**, **DATEV EXTF v700/21/v13**, and **Itemized Schedule C**.

- **Repository:** [https://github.com/CarrotGamesStudios/amazon-split-charge-allocator](https://github.com/CarrotGamesStudios/amazon-split-charge-allocator)
- **Specification site:** [https://carrotgamesstudios.github.io/amazon-split-charge-allocator/](https://carrotgamesstudios.github.io/amazon-split-charge-allocator/)
- **CSV specifications:** [docs/CSV-SPECS.md](docs/CSV-SPECS.md)
- **License:** MIT (`Copyright (c) 2026 CarrotGamesStudios LLC`)
- **Version:** `0.1.0` | **Runtime dependencies:** `0` | **Node:** `>= 20.0.0`

## Why This Exists

One Amazon order frequently ships in multiple packages and posts as multiple separate charges on a credit card statement. Spreading order-level coupons and sales tax with floating-point numbers introduces rounding drift: lines stop summing to the bank charge by one or two cents, and accounting imports break or leave reconciliation imbalances.

`amazon-split-charge-allocator` solves this using exact `BigInt` integer-cent math with zero floats and zero dependencies, plus validators that catch common QuickBooks Online, Xero, DATEV, and Schedule C CSV import errors before upload.

## Hamilton Largest-Remainder Method

For an integer total `T` and integer weights `w_0, ..., w_{n-1}` with `W = sum(|w_i|)`:

1. Compute integer floors `q_i = floor(|T| * |w_i| / W)` and exact remainders `r_i = (|T| * |w_i|) mod W` using `BigInt`.
2. Exclude zero-weight buckets from leftover cents (if all weights are `0`, fall back to uniform weights `1`).
3. Distribute the remaining `L = |T| - sum(q_i)` cents to the largest remainders, breaking exact ties strictly by **ascending index**.
4. Restore sign symmetry so refunds mirror purchases for uniform-sign weights (`-0` normalized to `0`).

| Example | Total | Weights | Output | Sum |
| --- | ---: | --- | --- | ---: |
| 3 x $10.00, $1.00 coupon | `100` | `[1000, 1000, 1000]` | `[34, 33, 33]` | `100` |
| $12.00 + $8.00, $1.01 coupon | `101` | `[1200, 800]` | `[61, 40]` | `101` |
| $1.00 + $3.00, $0.02 split (index beats weight) | `2` | `[100, 300]` | `[1, 1]` | `2` |

Every allocated line item satisfies:

```text
netAmountCents   = grossAmountCents - couponDiscountCents
totalAmountCents = netAmountCents + taxAmountCents
```

## Worked Example: $1,295.50 Split Into 3 Charges

Fictional Amazon US order `114-8829104-7712301`, placed `2026-08-05`, `USD`, Card `4819`:

| Split | Charge Date | Document ID | Items | Subtotal | Reconciled Tax | Card Charge |
| --- | --- | --- | --- | ---: | ---: | ---: |
| `1/3` | `2026-08-06` | `114-8829104-7712301-S1` | Synology DS923+ NAS (`$599.99`) + Samsung 990 PRO 2TB (`$164.99`) | `$764.98` | `$77.12` | `$842.10` |
| `2/3` | `2026-08-08` | `114-8829104-7712301-S2` | UniFi Lite 8-Port Switch (`$159.00`) + Cat6 Patch Cables 10-Pack (`$35.83`) | `$194.83` | `$19.67` | `$214.50` |
| `3/3` | `2026-08-11` | `114-8829104-7712301-S3` | APC Back-UPS Pro 1500VA (`$217.00`) | `$217.00` | `$21.90` | `$238.90` |
| **Total** | `2026-08-05` | `114-8829104-7712301` | 5 items (`84210 + 21450 + 23890 = 129550`) | **`$1,176.81`** | **`$118.69`** | **`$1,295.50`** |

Both `shipment_index` (with shipment hints) and `subset_sum` (without hints) recover the exact three shipments and reconcile per-shipment taxes to `[7712, 1967, 2190]` (sum `11869`).

## Installation & Usage

The package is not on npm yet. Build it from source and install the folder in your project:

```bash
git clone https://github.com/CarrotGamesStudios/amazon-split-charge-allocator.git
cd amazon-split-charge-allocator
npm ci && npm run build
cd ../your-project
npm install ../amazon-split-charge-allocator
```

ESM / TypeScript example (zero runtime dependencies):

```ts
import {
  allocateProportionalCents,
  allocateOrderItems,
  reconcileShipmentCharges,
  formatCents,
  parseDecimalToCents,
  validateQuickBooksBankCsv,
  validateXeroBillsCsv,
  validateDatevExtfCsv,
  validateScheduleCCsv,
} from 'amazon-split-charge-allocator';

const shares = allocateProportionalCents(100, [1000, 1000, 1000]); // [34, 33, 33]

const allocated = allocateOrderItems(
  [
    { asin: 'B0BMN65363', title: 'Synology 4-Bay DiskStation DS923+ NAS Server', grossAmountCents: 59999, shipmentIndex: 1 },
    { asin: 'B0BHJJ9Y77', title: 'Samsung 990 PRO 2TB NVMe M.2 Cache SSD', grossAmountCents: 16499, shipmentIndex: 1 },
    { asin: 'B094D4H9R5', title: 'Ubiquiti UniFi Lite 8-Port PoE+ Managed Switch', grossAmountCents: 15900, shipmentIndex: 2 },
    { asin: 'B085M9G331', title: 'Cable Matters Cat6 Snagless Ethernet Patch Cables 10-Pack', grossAmountCents: 3583, shipmentIndex: 2 },
    { asin: 'B06VY6FXMM', title: 'APC Back-UPS Pro 1500VA Sinewave Battery Backup', grossAmountCents: 21700, shipmentIndex: 3 },
  ],
  0,
  11869,
);

const receipts = reconcileShipmentCharges(allocated, [84210, 21450, 23890], {
  orderId: '114-8829104-7712301',
  cardLast4: '4819',
  currency: 'USD',
  chargeDates: ['2026-08-06', '2026-08-08', '2026-08-11'],
});

console.log(receipts.map((r) => `${r.receiptId}: ${formatCents(r.chargeAmountCents)} (tax ${formatCents(r.taxAmountCents)})`));
// ['114-8829104-7712301-S1: 842.10 (tax 77.12)', '114-8829104-7712301-S2: 214.50 (tax 19.67)', '114-8829104-7712301-S3: 238.90 (tax 21.90)']

const cents = parseDecimalToCents('$1,295.50'); // 129550

validateQuickBooksBankCsv(qboCsv, { expectedMode: '3col', expectedTotalCents: -cents });
validateXeroBillsCsv(xeroCsvChunks, { maxRowsPerFile: 500 });
validateDatevExtfCsv(datevCsv);
validateScheduleCCsv(scheduleCCsv);
```

## API Overview

### Allocation (`src/allocate.ts`)

- `assertSafeIntegerCents(value, label?)` - validates safe integer minor units, normalizes `-0` to `0`, throws `RangeError` on floats/`NaN`/`Infinity`.
- `formatCents(cents)` - pure integer formatting to ASCII decimals (`"1295.50"`, `"-42.10"`, `"0.00"`).
- `parseDecimalToCents(input)` - digit-based parser for US, EU, and accounting-parenthesis strings (no `parseFloat`).
- `allocateProportionalCents(totalCents, weights)` - `BigInt` Hamilton largest-remainder with ascending-index tie-break and sign symmetry.
- `allocateOrderItems(items, orderCouponCents?, orderTaxCents?)` - distributes order coupons and tax across taxable/exempt lines, explicit taxes, zero-price promos, and refunds.
- `reconcileShipmentCharges(items, shipmentChargesCents, options?)` - reconciles line items to actual card charges using strategies `'single_charge'`, `'shipment_index'`, `'subset_sum'`, or `'proportional_split'`.

Exported types: `OrderLineItemInput`, `AllocatedOrderLineItem`, `ReconcileShipmentOptions`, `ReconcileStrategy`, `ReconciledShipmentReceipt`.

### CSV Validation (`src/validators.ts`)

- `parseCsvRows(csvText, delimiter?)` - RFC-4180 parser stripping leading UTF-8 BOM.
- `validateQuickBooksBankCsv(csvText, options?)` - validates 3-column (`Date,Description,Amount`) and 4-column (`Date,Description,Credit,Debit`) bank CSVs, card separation, unused-cell emptiness, formula-injection risk, and optional total check.
- `validateXeroBillsCsv(csvInput, options?)` - validates 13 `*`-marked headers, `500`-row limit, invoice-atomic chunking, sub-cent `Quantity * UnitAmount` precision, and `Discount` double-deduction warning.
- `validateDatevExtfCsv(csvText)` - validates 31-field `EXTF` Line 1 header (SKR03 `"03"` / SKR04 `"04"` at field 27), 20-column Line 2 header, comma-decimal `Umsatz`, `S`/`H`, `DDMM`, and 60-character `Buchungstext`.
- `validateScheduleCCsv(csvText, options?)` - validates 20-column `CPA_Itemized_ScheduleC.csv` headers, per-row `ItemNet` and `LineTotal` invariants, `SplitPart`, and optional per-document total checks.

Exported header constants: `QBO_3COL_HEADERS`, `QBO_4COL_HEADERS`, `XERO_BILLS_HEADERS`, `DATEV_EXTF_HEADERS`, `SCHEDULE_C_HEADERS`.
Exported types: `ValidationSeverity`, `ValidationIssue`, `ValidationResult`.

## CSV Specification Summary

Full column tables, worked rows, and SKR03/SKR04 account mapping live in [docs/CSV-SPECS.md](docs/CSV-SPECS.md) and on [GitHub Pages](https://carrotgamesstudios.github.io/amazon-split-charge-allocator/):

- **QuickBooks Online**: 3-column (`Date`, `Description`, `Amount`) or 4-column (`Date`, `Description`, `Credit`, `Debit`), one file per card and currency, never `"0.00"` in unused Credit/Debit cells.
- **Xero Direct Bills**: 13 columns with required leading `*` asterisks, max `500` rows per file, invoice-atomic chunking, net `UnitAmount` with blank `Discount`.
- **DATEV EXTF v700/21/v13**: semicolon-delimited, 31-field header with `"03"` (SKR03) or `"04"` (SKR04) at field 27, 20 columns, comma-decimal `Umsatz`, `S`/`H`, `DDMM` `Belegdatum`, max 60-char `Buchungstext`.
- **Itemized Schedule C (`CPA_Itemized_ScheduleC.csv`)**: 20 columns preserving `ItemNet = ItemGross - CouponDiscount`, `LineTotal = ItemNet + AllocatedTax`, and exact per-`DocumentId` charge totals.

## Verification

```bash
npm run typecheck
npm run build
npm test
```

## Free Browser Tools & ReceiptZip

`amazon-split-charge-allocator` is the open-source MIT integer-cent allocation and CSV validation core. **ReceiptZip** is our browser extension for Chrome, Edge, Firefox, and Safari on iPhone and iPad. It is built by CarrotGamesStudios LLC using the same integer-cent math. PDFs generated by ReceiptZip are order-data summaries, not official seller invoices.

- [Split-Charge Calculator](https://receiptzip.app/split-charge-calculator)
- [ReceiptZip Interactive Demo](https://receiptzip.app/demo)
- [Amazon to QuickBooks Online Guide](https://receiptzip.app/amazon-to-quickbooks-online)
- [For Accountants & CPAs](https://receiptzip.app/for-accountants)

Support: `support@receiptzip.app`

## License & Disclaimer

MIT License. Copyright (c) 2026 CarrotGamesStudios LLC. See [LICENSE](LICENSE).

This project and ReceiptZip are independent of Amazon, Intuit (QuickBooks Online), Xero, and DATEV.
