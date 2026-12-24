import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DATEV_EXTF_HEADERS,
  QBO_3COL_HEADERS,
  QBO_4COL_HEADERS,
  SCHEDULE_C_HEADERS,
  XERO_BILLS_HEADERS,
  allocateOrderItems,
  allocateProportionalCents,
  assertSafeIntegerCents,
  formatCents,
  parseCsvRows,
  parseDecimalToCents,
  reconcileShipmentCharges,
  validateDatevExtfCsv,
  validateQuickBooksBankCsv,
  validateScheduleCCsv,
  validateXeroBillsCsv,
} from '../src/index.ts';
import type { OrderLineItemInput, ReconciledShipmentReceipt } from '../src/index.ts';

interface FixtureFile {
  description: string;
  order: {
    orderId: string;
    orderDate: string;
    marketplace: string;
    currency: string;
    cardLast4: string;
    subtotalCents: number;
    couponCents: number;
    taxCents: number;
    orderTotalCents: number;
    items: OrderLineItemInput[];
  };
  shipmentCharges: Array<{
    splitIndex: number;
    chargeDate: string;
    amountCents: number;
    expectedTaxCents: number;
    cardLast4: string;
  }>;
  sampleCsvs: {
    qbo3Col: string;
    qbo4Col: string;
    xeroBills: string;
    datevExtfSkr03: string;
    scheduleC: string;
  };
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = path.join(repoRoot, 'fixtures', 'sample-three-shipment-order.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as FixtureFile;

function assertReceiptInvariants(
  receipts: readonly ReconciledShipmentReceipt[],
  expectedCharges: readonly number[]
): void {
  assert.equal(receipts.length, expectedCharges.length);
  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i];
    assert.ok(r !== undefined);
    assert.equal(r.splitIndex, i + 1);
    assert.equal(r.splitCount, expectedCharges.length);
    assert.equal(r.chargeAmountCents, expectedCharges[i]);

    let subtotal = 0;
    let coupon = 0;
    let net = 0;
    let tax = 0;
    let total = 0;
    for (const item of r.items) {
      assert.equal(item.netAmountCents, item.grossAmountCents - item.couponDiscountCents);
      assert.equal(item.totalAmountCents, item.netAmountCents + item.taxAmountCents);
      subtotal += item.grossAmountCents;
      coupon += item.couponDiscountCents;
      net += item.netAmountCents;
      tax += item.taxAmountCents;
      total += item.totalAmountCents;
    }
    assert.equal(r.subtotalCents, subtotal);
    assert.equal(r.couponDiscountCents, coupon);
    assert.equal(r.netSubtotalCents, net);
    assert.equal(r.taxAmountCents, tax);
    assert.equal(total, r.chargeAmountCents);
    assert.equal(net + tax, r.chargeAmountCents);
  }
}

function makeSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('assertSafeIntegerCents / formatCents / parseDecimalToCents', () => {
  it('validates safe integers and normalizes -0 to 0', () => {
    assert.equal(Object.is(assertSafeIntegerCents(-0), 0), true);
    assert.equal(assertSafeIntegerCents(42), 42);
    assert.equal(assertSafeIntegerCents(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
    assert.equal(assertSafeIntegerCents(Number.MIN_SAFE_INTEGER), Number.MIN_SAFE_INTEGER);
    assert.throws(() => assertSafeIntegerCents(1.5), RangeError);
    assert.throws(() => assertSafeIntegerCents(Number.NaN), RangeError);
    assert.throws(() => assertSafeIntegerCents(Number.POSITIVE_INFINITY), RangeError);
    assert.throws(() => assertSafeIntegerCents(Number.MAX_SAFE_INTEGER + 1), RangeError);
  });

  it('formats integer cents without floating point math', () => {
    assert.equal(formatCents(0), '0.00');
    assert.equal(formatCents(-0), '0.00');
    assert.equal(formatCents(5), '0.05');
    assert.equal(formatCents(-4210), '-42.10');
    assert.equal(formatCents(129550), '1295.50');
    assert.equal(formatCents(Number.MAX_SAFE_INTEGER), '90071992547409.91');
    assert.equal(formatCents(Number.MIN_SAFE_INTEGER), '-90071992547409.91');
    assert.throws(() => formatCents(12.34), RangeError);
  });

  it('parses US, EU, accounting parens, currency prefixes, and rejects garbage', () => {
    assert.equal(parseDecimalToCents('1295.50'), 129550);
    assert.equal(parseDecimalToCents('-842.10'), -84210);
    assert.equal(parseDecimalToCents('$1,295.50'), 129550);
    assert.equal(parseDecimalToCents('(12.34)'), -1234);
    assert.equal(parseDecimalToCents('EUR 1.234,56'), 123456);
    assert.equal(parseDecimalToCents('1.234.567'), 123456700);
    assert.equal(parseDecimalToCents('1,234'), 123400);
    assert.equal(parseDecimalToCents('12,5'), 1250);
    assert.equal(parseDecimalToCents('3.459'), 346);
    assert.equal(parseDecimalToCents('-3.455'), -346);
    assert.equal(parseDecimalToCents('3.4500'), 345);
    assert.equal(parseDecimalToCents('12.34 USD'), 1234);
    assert.equal(Object.is(parseDecimalToCents('-0.00'), 0), true);
    assert.equal(Object.is(parseDecimalToCents('(0.00)'), 0), true);

    assert.throws(() => parseDecimalToCents(''), RangeError);
    assert.throws(() => parseDecimalToCents('   '), RangeError);
    assert.throws(() => parseDecimalToCents('abc'), RangeError);
    assert.throws(() => parseDecimalToCents('NaN'), RangeError);
    assert.throws(() => parseDecimalToCents('Infinity'), RangeError);
    assert.throws(() => parseDecimalToCents('1e5'), RangeError);
    assert.throws(() => parseDecimalToCents('$12.3.4'), RangeError);
    assert.throws(() => parseDecimalToCents('12,34,56'), RangeError);
    assert.throws(() => parseDecimalToCents('-(12.34)'), RangeError);
    assert.throws(() => parseDecimalToCents('99999999999999999999.00'), RangeError);
  });
});

describe('allocateProportionalCents', () => {
  it('handles canonical Hamilton largest-remainder cases and tie-breaks', () => {
    assert.deepEqual(allocateProportionalCents(100, [1000, 1000, 1000]), [34, 33, 33]);
    assert.deepEqual(allocateProportionalCents(101, [1200, 800]), [61, 40]);
    assert.deepEqual(allocateProportionalCents(-100, [1, 1, 1]), [-34, -33, -33]);
    assert.deepEqual(allocateProportionalCents(1, [0, 1000, 1000]), [0, 1, 0]);
    assert.deepEqual(allocateProportionalCents(100, [0, 0, 0]), [34, 33, 33]);
    assert.deepEqual(allocateProportionalCents(100, []), []);
    assert.deepEqual(allocateProportionalCents(0, [10, 20, 30]), [0, 0, 0]);
    assert.deepEqual(allocateProportionalCents(100, [2000, -500]), [133, -33]);
    // Tie-break strictly by ascending index even when the later bucket has larger weight.
    assert.deepEqual(allocateProportionalCents(2, [100, 300]), [1, 1]);
    assert.deepEqual(allocateProportionalCents(2, [500, 1000, 500]), [1, 1, 0]);
  });

  it('uses BigInt math safely beyond Number.MAX_SAFE_INTEGER intermediate products', () => {
    const big = 5_000_000_000_000;
    const res = allocateProportionalCents(big, [big, big, big]);
    assert.equal(
      res.reduce((acc, v) => acc + v, 0),
      big
    );
    assert.deepEqual(res, [1_666_666_666_667, 1_666_666_666_667, 1_666_666_666_666]);
  });

  it('rejects non-integer, NaN, and Infinity inputs', () => {
    assert.throws(() => allocateProportionalCents(10.5, [1, 1]), RangeError);
    assert.throws(() => allocateProportionalCents(10, [1, 2.5]), RangeError);
    assert.throws(() => allocateProportionalCents(Number.NaN, [1, 1]), RangeError);
    assert.throws(() => allocateProportionalCents(10, [Number.POSITIVE_INFINITY, 1]), RangeError);
  });

  it('satisfies exact-sum and sign-symmetry invariants over 500 seeded cases', () => {
    const rng = makeSeededRng(0x5eed2026);
    for (let iter = 0; iter < 500; iter++) {
      const len = 1 + Math.floor(rng() * 8);
      const total = Math.floor(rng() * 200_001) - 100_000;
      const weights: number[] = [];
      const mixedSign = iter % 5 === 0;
      for (let i = 0; i < len; i++) {
        const w = Math.floor(rng() * 10_000);
        weights.push(mixedSign && rng() < 0.35 ? -w : w);
      }

      const forward = allocateProportionalCents(total, weights);
      assert.equal(forward.length, len);
      assert.equal(
        forward.reduce((acc, v) => acc + v, 0),
        total
      );
      for (const value of forward) {
        assert.equal(Number.isSafeInteger(value), true);
        assert.equal(Object.is(value, -0), false);
      }

      if (!mixedSign) {
        const negated = allocateProportionalCents(-total, weights);
        assert.deepEqual(
          negated,
          forward.map((v) => (v === 0 ? 0 : -v))
        );
      }
    }
  });
});

describe('allocateOrderItems', () => {
  it('allocates direct discounts, order coupon, taxable vs exempt items, promo zero item, and explicit tax', () => {
    const items: OrderLineItemInput[] = [
      { title: 'Widget A', grossAmountCents: 10000, directDiscountCents: 500, taxable: true },
      { title: 'Grocery Exempt', grossAmountCents: 4000, taxable: false },
      { title: 'Free Promo Sticker', grossAmountCents: 0, taxable: true },
      { title: 'Device With Explicit Tax', grossAmountCents: 5000, taxable: true, explicitTaxCents: 400 },
    ];
    const allocated = allocateOrderItems(items, 1000, 1200);
    assert.equal(allocated.length, 4);
    assert.equal(allocated[1]?.taxAmountCents, 0);
    assert.equal(allocated[2]?.couponDiscountCents, 0);
    assert.equal(allocated[2]?.taxAmountCents, 0);
    assert.equal(allocated[3]?.taxAmountCents, 400);
    assert.equal(allocated[0]?.taxAmountCents, 800);

    let sumTax = 0;
    for (const item of allocated) {
      assert.equal(item.netAmountCents, item.grossAmountCents - item.couponDiscountCents);
      assert.equal(item.totalAmountCents, item.netAmountCents + item.taxAmountCents);
      sumTax += item.taxAmountCents;
    }
    assert.equal(sumTax, 1200);
  });

  it('normalizes refund coupon reversals to non-positive values', () => {
    const refunded = allocateOrderItems(
      [
        { title: 'Returned Item 1', grossAmountCents: -6000, directDiscountCents: 500 },
        { title: 'Returned Item 2', grossAmountCents: -4000 },
      ],
      500,
      -800
    );
    let taxSum = 0;
    for (const item of refunded) {
      assert.equal(item.couponDiscountCents <= 0, true);
      assert.equal(item.netAmountCents, item.grossAmountCents - item.couponDiscountCents);
      assert.equal(item.totalAmountCents, item.netAmountCents + item.taxAmountCents);
      taxSum += item.taxAmountCents;
    }
    assert.equal(taxSum, -800);
  });

  it('rejects invalid allocations', () => {
    assert.throws(() => allocateOrderItems([{ title: 'Bad', grossAmountCents: 10.5 }]), RangeError);
    assert.throws(
      () => allocateOrderItems([{ title: 'Exempt', grossAmountCents: 1000, taxable: false }], 0, 80),
      RangeError
    );
    assert.throws(
      () => allocateOrderItems([{ title: 'Refund', grossAmountCents: -1000 }], 0, 80),
      RangeError
    );
    assert.throws(
      () => allocateOrderItems([{ title: 'OverCoupon', grossAmountCents: 1000 }], 1200, 0),
      RangeError
    );
    assert.throws(() => allocateOrderItems([], 100, 0), RangeError);
    assert.deepEqual(allocateOrderItems([], 0, 0), []);
  });
});

describe('reconcileShipmentCharges', () => {
  const charges = fixture.shipmentCharges.map((c) => c.amountCents);
  const chargeDates = fixture.shipmentCharges.map((c) => c.chargeDate);
  const expectedTaxes = fixture.shipmentCharges.map((c) => c.expectedTaxCents);

  it('reconciles the golden three-shipment fixture via shipment_index', () => {
    const receipts = reconcileShipmentCharges(fixture.order.items, charges, {
      orderId: fixture.order.orderId,
      orderCouponCents: fixture.order.couponCents,
      orderTaxCents: fixture.order.taxCents,
      cardLast4: fixture.order.cardLast4,
      chargeDates,
      currency: fixture.order.currency,
    });
    assertReceiptInvariants(receipts, charges);
    assert.deepEqual(
      receipts.map((r) => r.strategy),
      ['shipment_index', 'shipment_index', 'shipment_index']
    );
    assert.deepEqual(
      receipts.map((r) => r.taxAmountCents),
      expectedTaxes
    );
    assert.deepEqual(
      receipts.map((r) => r.chargeDate),
      chargeDates
    );
    assert.equal(receipts[0]?.cardLast4, '4819');
  });

  it('reconciles the golden fixture WITHOUT shipmentIndex via subset_sum', () => {
    const strippedItems: OrderLineItemInput[] = fixture.order.items.map((item) => ({
      asin: item.asin,
      sku: item.sku,
      title: item.title,
      quantity: item.quantity,
      grossAmountCents: item.grossAmountCents,
      taxable: item.taxable,
      category: item.category,
    }));
    const receipts = reconcileShipmentCharges(strippedItems, charges, {
      orderId: fixture.order.orderId,
      orderTaxCents: fixture.order.taxCents,
      cardLast4: fixture.order.cardLast4,
      currency: fixture.order.currency,
    });
    assertReceiptInvariants(receipts, charges);
    assert.deepEqual(
      receipts.map((r) => r.strategy),
      ['subset_sum', 'subset_sum', 'subset_sum']
    );
    assert.deepEqual(
      receipts.map((r) => r.taxAmountCents),
      expectedTaxes
    );
  });

  it('handles multi-shipment orders with order-level coupon and tax', () => {
    const receipts = reconcileShipmentCharges(
      [
        { title: 'Item A', grossAmountCents: 6000, shipmentIndex: 1 },
        { title: 'Item B', grossAmountCents: 4000, shipmentIndex: 2 },
      ],
      [5832, 3888],
      { orderId: 'ORD-COUPON', orderCouponCents: 1000, orderTaxCents: 720 }
    );
    assertReceiptInvariants(receipts, [5832, 3888]);
    assert.equal(receipts[0]?.strategy, 'shipment_index');
    assert.equal(
      receipts.reduce((acc, r) => acc + r.couponDiscountCents, 0),
      1000
    );
    assert.equal(
      receipts.reduce((acc, r) => acc + r.taxAmountCents, 0),
      720
    );
  });

  it('falls back to proportional_split for a single item split across two charges', () => {
    const receipts = reconcileShipmentCharges(
      [{ title: 'Bulk Supply Pack', grossAmountCents: 10000 }],
      [5401, 5399],
      { orderId: 'ORD-PROP', orderTaxCents: 800 }
    );
    assertReceiptInvariants(receipts, [5401, 5399]);
    assert.deepEqual(
      receipts.map((r) => r.strategy),
      ['proportional_split', 'proportional_split']
    );
    assert.equal(
      receipts.reduce((acc, r) => acc + r.taxAmountCents, 0),
      800
    );
  });

  it('applies gift card offsets to net without reducing tax', () => {
    const receipts = reconcileShipmentCharges(
      [
        { title: 'Monitor', grossAmountCents: 20000, shipmentIndex: 1 },
        { title: 'Cable', grossAmountCents: 5000, shipmentIndex: 2 },
      ],
      [20600, 5400],
      { orderId: 'ORD-GC', orderTaxCents: 2000, giftCardCents: 1000 }
    );
    assertReceiptInvariants(receipts, [20600, 5400]);
    assert.equal(
      receipts.reduce((acc, r) => acc + r.taxAmountCents, 0),
      2000
    );
    assert.equal(
      receipts.reduce((acc, r) => acc + r.giftCardAppliedCents, 0),
      1000
    );
    assert.equal(receipts[0]?.giftCardAppliedCents, 1000);
    assert.equal(receipts[1]?.giftCardAppliedCents, 0);
  });

  it('throws on unbalanced charge totals', () => {
    assert.throws(
      () =>
        reconcileShipmentCharges(fixture.order.items, [84210, 21450, 23891], {
          orderTaxCents: fixture.order.taxCents,
        }),
      RangeError
    );
  });
});

describe('CSV validators', () => {
  it('parses RFC-4180 CSV with BOM, quotes, escaped quotes, and embedded newlines', () => {
    const parsed = parseCsvRows('\uFEFFA,B\r\n"hello, ""world""","line1\nline2"\r\n');
    assert.deepEqual(parsed, [
      ['A', 'B'],
      ['hello, "world"', 'line1\nline2'],
    ]);
  });

  it('validates QuickBooks 3-col and 4-col fixtures and flags violations', () => {
    const res3 = validateQuickBooksBankCsv(fixture.sampleCsvs.qbo3Col, {
      expectedMode: '3col',
      expectedTotalCents: -129550,
    });
    assert.equal(res3.valid, true);
    assert.equal(res3.errors.length, 0);
    assert.equal(res3.warnings.length, 0);

    const res4 = validateQuickBooksBankCsv(fixture.sampleCsvs.qbo4Col, {
      expectedMode: '4col',
      expectedTotalCents: -129550,
    });
    assert.equal(res4.valid, true);
    assert.equal(res4.errors.length, 0);
    assert.equal(res4.warnings.length, 0);

    const mixedCard = [
      QBO_3COL_HEADERS.join(','),
      '08/06/2026,AMAZON Card 4819,-10.00',
      '08/07/2026,AMAZON Card 9911,-20.00',
    ].join('\n');
    assert.equal(
      validateQuickBooksBankCsv(mixedCard).errors.some((e) => e.code === 'QBO_MIXED_CARD_ACCOUNTS'),
      true
    );

    const zeroUnused = [
      QBO_4COL_HEADERS.join(','),
      '08/06/2026,AMAZON Card 4819,0.00,10.00',
    ].join('\n');
    const zeroRes = validateQuickBooksBankCsv(zeroUnused);
    assert.equal(zeroRes.errors.some((e) => e.code === 'QBO_ZERO_UNUSED_CELL'), true);
    assert.equal(zeroRes.errors.some((e) => e.code === 'QBO_BOTH_CREDIT_AND_DEBIT'), true);

    const badAmount = [
      QBO_3COL_HEADERS.join(','),
      '2026-08-06,AMAZON Card 4819,$10.00',
      '08/07/2026,"=HYPERLINK(""x"") Card 4819",-20.00',
    ].join('\n');
    const badRes = validateQuickBooksBankCsv(badAmount, { expectedTotalCents: -1000 });
    assert.equal(badRes.errors.some((e) => e.code === 'QBO_INVALID_AMOUNT'), true);
    assert.equal(badRes.errors.some((e) => e.code === 'QBO_MIXED_DATE_FORMATS'), true);
    assert.equal(badRes.errors.some((e) => e.code === 'QBO_TOTAL_MISMATCH'), true);
    assert.equal(badRes.warnings.some((w) => w.code === 'QBO_FORMULA_INJECTION_RISK'), true);
  });

  it('validates Xero Bills fixture, chunks, atomic invoices, sub-cent drift, and discount warning', () => {
    const res = validateXeroBillsCsv(fixture.sampleCsvs.xeroBills);
    assert.equal(res.valid, true);
    assert.equal(res.errors.length, 0);
    assert.equal(res.warnings.length, 0);

    const missingStar = [
      XERO_BILLS_HEADERS.map((h) => h.replace(/^\*/, '')).join(','),
      'Amazon,INV-1,2026-08-06,2026-08-06,,Item,1,10.00,,429,TAX001,0.80,USD',
    ].join('\n');
    assert.equal(
      validateXeroBillsCsv(missingStar).errors.some((e) => e.code === 'XERO_INVALID_HEADERS'),
      true
    );

    const buildXeroChunk = (startIdx: number, count: number, invPrefix = 'INV'): string => {
      const lines = [XERO_BILLS_HEADERS.join(',')];
      for (let i = 0; i < count; i++) {
        lines.push(
          `Amazon,${invPrefix}-${startIdx + i},2026-08-06,2026-08-06,,Item ${i},1,10.00,,429,TAX001,0.80,USD`
        );
      }
      return lines.join('\n');
    };

    assert.equal(
      validateXeroBillsCsv(buildXeroChunk(1, 501)).errors.some(
        (e) => e.code === 'XERO_CHUNK_ROW_LIMIT_EXCEEDED'
      ),
      true
    );

    const twoValidChunks = [buildXeroChunk(1, 500, 'A'), buildXeroChunk(1, 500, 'B')];
    assert.equal(validateXeroBillsCsv(twoValidChunks).valid, true);

    const splitChunk1 = [
      XERO_BILLS_HEADERS.join(','),
      'Amazon,INV-SHARED,2026-08-06,2026-08-06,,Item 1,1,10.00,,429,TAX001,0.80,USD',
    ].join('\n');
    const splitChunk2 = [
      XERO_BILLS_HEADERS.join(','),
      'Amazon,INV-SHARED,2026-08-06,2026-08-06,,Item 2,1,20.00,,429,TAX001,1.60,USD',
    ].join('\n');
    assert.equal(
      validateXeroBillsCsv([splitChunk1, splitChunk2]).errors.some(
        (e) => e.code === 'XERO_SPLIT_INVOICE_ACROSS_CHUNKS'
      ),
      true
    );

    const subcentAndDiscount = [
      XERO_BILLS_HEADERS.join(','),
      'Amazon,INV-DRIFT,2026-08-06,2026-08-06,,Bulk,0.333,10.01,1.00,429,TAX001,0.00,USD',
    ].join('\n');
    const driftRes = validateXeroBillsCsv(subcentAndDiscount);
    assert.equal(driftRes.errors.some((e) => e.code === 'XERO_SUBCENT_LINE_DRIFT'), true);
    assert.equal(
      driftRes.warnings.some((w) => w.code === 'XERO_DISCOUNT_DOUBLE_DEDUCTION_RISK'),
      true
    );
  });

  it('validates DATEV EXTF SKR03 fixture, SKR04 variant, and rejects malformed rows', () => {
    const res03 = validateDatevExtfCsv(fixture.sampleCsvs.datevExtfSkr03);
    assert.equal(res03.valid, true);
    assert.equal(res03.errors.length, 0);
    assert.equal(res03.warnings.length, 0);
    assert.equal(res03.stats['skr'], 'SKR03');

    const skr04 = fixture.sampleCsvs.datevExtfSkr03.replace('"03"', '"04"');
    const res04 = validateDatevExtfCsv(skr04);
    assert.equal(res04.valid, true);
    assert.equal(res04.stats['skr'], 'SKR04');

    const wrongFieldCount = ['"EXTF";700;21', DATEV_EXTF_HEADERS.join(';')].join('\n');
    assert.equal(
      validateDatevExtfCsv(wrongFieldCount).errors.some(
        (e) => e.code === 'DATEV_INVALID_HEADER_FIELD_COUNT'
      ),
      true
    );

    const badSkr = fixture.sampleCsvs.datevExtfSkr03.replace('"03"', '"99"');
    assert.equal(
      validateDatevExtfCsv(badSkr).errors.some((e) => e.code === 'DATEV_INVALID_SKR'),
      true
    );

    const headerLine = fixture.sampleCsvs.datevExtfSkr03.split('\n')[0] ?? '';
    const badRow = [
      headerLine,
      DATEV_EXTF_HEADERS.join(';'),
      `842.10;X;USD;;;;4980;1200;;0608;INV;;;${'A'.repeat(61)};;;;;;`,
    ].join('\n');
    const badRes = validateDatevExtfCsv(badRow);
    assert.equal(badRes.errors.some((e) => e.code === 'DATEV_INVALID_AMOUNT'), true);
    assert.equal(badRes.errors.some((e) => e.code === 'DATEV_INVALID_SH_INDICATOR'), true);
    assert.equal(badRes.errors.some((e) => e.code === 'DATEV_BUCHUNGSTEXT_TOO_LONG'), true);
  });

  it('validates Schedule C fixture and flags net/total/split/document mismatches', () => {
    const expectedByDoc: Record<string, number> = {
      '114-8829104-7712301-S1': 84210,
      '114-8829104-7712301-S2': 21450,
      '114-8829104-7712301-S3': 23890,
    };
    const res = validateScheduleCCsv(fixture.sampleCsvs.scheduleC, {
      expectedTotalCentsByDocument: expectedByDoc,
    });
    assert.equal(res.valid, true);
    assert.equal(res.errors.length, 0);
    assert.equal(res.warnings.length, 0);

    const badRow = [
      SCHEDULE_C_HEADERS.join(','),
      '2026-08-06,2026-08-05,Amazon,online,amazon.com,USD,4819,DOC-1,4/3,reconciled,SKU1,Item,1,10.00,1.00,8.00,1.00,10.00,Hardware,DOC-1.pdf',
    ].join('\n');
    const badRes = validateScheduleCCsv(badRow, {
      expectedTotalCentsByDocument: { 'DOC-1': 999 },
    });
    assert.equal(badRes.errors.some((e) => e.code === 'SCHEDULE_C_INVALID_SPLIT_PART'), true);
    assert.equal(badRes.errors.some((e) => e.code === 'SCHEDULE_C_NET_MISMATCH'), true);
    assert.equal(badRes.errors.some((e) => e.code === 'SCHEDULE_C_LINE_TOTAL_MISMATCH'), true);
    assert.equal(badRes.errors.some((e) => e.code === 'SCHEDULE_C_DOCUMENT_TOTAL_MISMATCH'), true);
  });
});

describe('repository hygiene', () => {
  it('contains no banned dashes, unfinished markers, or private/closed-source tokens', () => {
    const targets = [
      'src',
      'tests',
      'fixtures',
      'docs',
      'README.md',
      'LICENSE',
      'package.json',
      'jsr.json',
      '.github',
    ];

    const files: string[] = [];
    const walk = (absPath: string): void => {
      if (!fs.existsSync(absPath)) {
        return;
      }
      const stat = fs.statSync(absPath);
      if (stat.isFile()) {
        files.push(absPath);
        return;
      }
      if (stat.isDirectory()) {
        for (const entry of fs.readdirSync(absPath)) {
          walk(path.join(absPath, entry));
        }
      }
    };

    for (const rel of targets) {
      walk(path.join(repoRoot, rel));
    }

    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'em dash char', regex: new RegExp('\u2014') },
      { label: 'en dash char', regex: new RegExp('\u2013') },
      { label: 'mdash entity', regex: new RegExp('&' + 'mdash;', 'i') },
      { label: 'ndash entity', regex: new RegExp('&' + 'ndash;', 'i') },
      { label: '8212 entity', regex: new RegExp('&#' + '8212;') },
      { label: '8211 entity', regex: new RegExp('&#' + '8211;') },
      { label: 'unfinished marker 1', regex: new RegExp('\\b' + 'TO' + 'DO' + '\\b') },
      { label: 'unfinished marker 2', regex: new RegExp('\\b' + 'FIX' + 'ME' + '\\b') },
      { label: 'unfinished marker 3', regex: new RegExp('\\b' + 'HA' + 'CK' + '\\b') },
      { label: 'unfinished marker 4', regex: new RegExp('\\b' + 'XX' + 'X' + '\\b') },
      { label: 'unfinished marker 5', regex: new RegExp('\\b' + 'TB' + 'D' + '\\b') },
      { label: 'unfinished marker 6', regex: new RegExp('\\b' + 'WI' + 'P' + '\\b') },
      { label: 'ts ignore', regex: new RegExp('@ts-' + 'ignore') },
      { label: 'ts expect error', regex: new RegExp('@ts-' + 'expect-error') },
      { label: 'test skip', regex: new RegExp('test\\.' + 'skip') },
      { label: 'private token 1', regex: new RegExp('po' + 'lar', 'i') },
      { label: 'private token 2', regex: new RegExp('lemon' + 'squeezy', 'i') },
      { label: 'private token 3', regex: new RegExp('vid' + 'seeds', 'i') },
      { label: 'private token 4', regex: new RegExp('@gm' + 'ail', 'i') },
      { label: 'private token 5', regex: new RegExp('costco-' + 'graphql', 'i') },
      { label: 'private token 6', regex: new RegExp('\\b' + 'w' + 'xt' + '\\b', 'i') },
    ];

    const violations: string[] = [];
    for (const filePath of files) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(repoRoot, filePath);
      for (const rule of forbiddenPatterns) {
        if (rule.regex.test(content)) {
          violations.push(`${rel}: matched ${rule.label}`);
        }
      }
    }

    assert.deepEqual(violations, []);
  });
});
