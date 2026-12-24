export interface OrderLineItemInput {
  id?: string;
  sku?: string;
  asin?: string;
  title: string;
  quantity?: number;
  grossAmountCents: number;
  directDiscountCents?: number;
  taxable?: boolean;
  explicitTaxCents?: number;
  shipmentIndex?: number;
  category?: string;
}

export interface AllocatedOrderLineItem {
  id?: string;
  sku?: string;
  asin?: string;
  title: string;
  quantity: number;
  grossAmountCents: number;
  couponDiscountCents: number;
  netAmountCents: number;
  taxAmountCents: number;
  totalAmountCents: number;
  taxable: boolean;
  shipmentIndex?: number;
  category?: string;
}

export interface ReconcileShipmentOptions {
  orderCouponCents?: number;
  orderTaxCents?: number;
  giftCardCents?: number;
  cardLast4?: string;
  orderId?: string;
  chargeDates?: readonly string[];
  currency?: string;
}

export type ReconcileStrategy =
  | 'single_charge'
  | 'shipment_index'
  | 'subset_sum'
  | 'proportional_split';

export interface ReconciledShipmentReceipt {
  receiptId: string;
  splitIndex: number;
  splitCount: number;
  chargeDate?: string;
  cardLast4?: string;
  currency?: string;
  chargeAmountCents: number;
  subtotalCents: number;
  couponDiscountCents: number;
  netSubtotalCents: number;
  taxAmountCents: number;
  giftCardAppliedCents: number;
  strategy: ReconcileStrategy;
  items: AllocatedOrderLineItem[];
}

const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const TAX_ROUNDING_TOLERANCE_CENTS = 5;
const SUBSET_SUM_MAX_ITEMS = 14;
const SUBSET_SUM_MAX_NODES = 200_000;
const BIJECTION_DP_MAX_GROUPS = 8;

const KNOWN_CURRENCY_CODES = new Set([
  'USD',
  'EUR',
  'GBP',
  'CAD',
  'AUD',
  'JPY',
  'CHF',
  'SEK',
  'NOK',
  'DKK',
  'PLN',
  'MXN',
  'BRL',
  'INR',
  'SGD',
  'HKD',
  'NZD',
  'CNY',
  'KRW',
]);

/**
 * Validates that a value is a safe integer number of minor currency units
 * (cents/pence) and normalizes -0 to 0.
 */
export function assertSafeIntegerCents(value: number, label = 'cents'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new RangeError(
      `${label} must be a safe integer number of minor units, received ${String(value)}`
    );
  }
  return value === 0 ? 0 : value;
}

function assertBigIntSafeCents(value: bigint, label: string): number {
  if (value < MIN_SAFE_BIG || value > MAX_SAFE_BIG) {
    throw new RangeError(
      `${label} exceeds safe integer bounds: ${value.toString()}`
    );
  }
  const num = Number(value);
  return num === 0 ? 0 : num;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function absBig(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function sumBig(values: readonly number[]): bigint {
  let total = 0n;
  for (let i = 0; i < values.length; i++) {
    total += BigInt(values[i] ?? 0);
  }
  return total;
}

/**
 * Formats integer minor units as a plain ASCII decimal string with 2 decimal
 * places (for example, 129550 -> "1295.50", -4210 -> "-42.10", 0 -> "0.00").
 */
export function formatCents(cents: number): string {
  const safe = assertSafeIntegerCents(cents, 'cents');
  const big = BigInt(safe);
  const negative = big < 0n;
  const abs = negative ? -big : big;
  const whole = abs / 100n;
  const fraction = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
}

function stripCurrencyAffix(raw: string): { text: string; negativeFromSign: boolean } {
  let text = raw.trim();
  let negativeFromSign = false;
  let seenSign = false;

  const consumeLeadingSign = (): boolean => {
    if (text.startsWith('-') || text.startsWith('+')) {
      if (seenSign) {
        throw new RangeError(`Invalid monetary string: ${raw}`);
      }
      seenSign = true;
      negativeFromSign = text.startsWith('-');
      text = text.slice(1).trim();
      return true;
    }
    return false;
  };

  const consumeLeadingCurrency = (): boolean => {
    if (
      text.startsWith('$') ||
      text.startsWith('\u20ac') ||
      text.startsWith('\u00a3') ||
      text.startsWith('\u00a5')
    ) {
      text = text.slice(1).trim();
      return true;
    }
    const prefixCodeMatch = /^([A-Z]{3})\s+(.*)$/.exec(text);
    if (prefixCodeMatch !== null) {
      const code = prefixCodeMatch[1];
      const rest = prefixCodeMatch[2];
      if (code !== undefined && rest !== undefined && KNOWN_CURRENCY_CODES.has(code)) {
        text = rest.trim();
        return true;
      }
    }
    const dollarCodeMatch = /^(CA|US|AU|NZ|HK|SG)\$\s*(.*)$/.exec(text);
    if (dollarCodeMatch !== null) {
      const rest = dollarCodeMatch[2];
      if (rest !== undefined) {
        text = rest.trim();
        return true;
      }
    }
    return false;
  };

  consumeLeadingSign();
  const hadLeadingCurrency = consumeLeadingCurrency();
  consumeLeadingSign();

  if (!hadLeadingCurrency) {
    const suffixCodeMatch = /^(.*?)\s+([A-Z]{3})$/.exec(text);
    if (suffixCodeMatch !== null) {
      const body = suffixCodeMatch[1];
      const code = suffixCodeMatch[2];
      if (body !== undefined && code !== undefined && KNOWN_CURRENCY_CODES.has(code)) {
        text = body.trim();
      }
    } else if (
      text.endsWith('$') ||
      text.endsWith('\u20ac') ||
      text.endsWith('\u00a3') ||
      text.endsWith('\u00a5')
    ) {
      text = text.slice(0, -1).trim();
    }
  }

  return { text, negativeFromSign };
}

/**
 * Parses a decimal monetary string into integer minor units strictly via
 * string digit parsing (never parseFloat). Supports US/EU separators,
 * accounting parentheses, currency prefixes/suffixes, and half-up rounding
 * on the 3rd decimal digit.
 */
export function parseDecimalToCents(input: string): number {
  if (typeof input !== 'string') {
    throw new RangeError(`Expected monetary string, received ${typeof input}`);
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new RangeError('Monetary string must not be empty');
  }

  let negative = false;
  let core = trimmed;

  if (core.startsWith('(') && core.endsWith(')')) {
    negative = true;
    core = core.slice(1, -1).trim();
    if (core.length === 0 || core.startsWith('-') || core.startsWith('+')) {
      throw new RangeError(`Invalid accounting parenthesized amount: ${input}`);
    }
  }

  const stripped = stripCurrencyAffix(core);
  if (negative && stripped.negativeFromSign) {
    throw new RangeError(`Conflicting signs in monetary string: ${input}`);
  }
  negative = negative || stripped.negativeFromSign;
  const numeric = stripped.text;

  if (numeric.length === 0) {
    throw new RangeError(`Invalid monetary string: ${input}`);
  }

  const hasDot = numeric.includes('.');
  const hasComma = numeric.includes(',');

  let intPart = '';
  let fracPart = '';

  if (hasDot && hasComma) {
    if (numeric.lastIndexOf(',') > numeric.lastIndexOf('.')) {
      if (!/^\d{1,3}(?:\.\d{3})*(?:,\d+)?$/.test(numeric)) {
        throw new RangeError(`Invalid European monetary format: ${input}`);
      }
      const parts = numeric.split(',');
      intPart = (parts[0] ?? '').replace(/\./g, '');
      fracPart = parts[1] ?? '';
    } else {
      if (!/^\d{1,3}(?:,\d{3})*(?:\.\d+)?$/.test(numeric)) {
        throw new RangeError(`Invalid US monetary format: ${input}`);
      }
      const parts = numeric.split('.');
      intPart = (parts[0] ?? '').replace(/,/g, '');
      fracPart = parts[1] ?? '';
    }
  } else if (hasComma) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(numeric)) {
      intPart = numeric.replace(/,/g, '');
      fracPart = '';
    } else if (/^\d*,\d+$/.test(numeric)) {
      const parts = numeric.split(',');
      intPart = parts[0] && parts[0].length > 0 ? parts[0] : '0';
      fracPart = parts[1] ?? '';
    } else {
      throw new RangeError(`Invalid comma-formatted monetary string: ${input}`);
    }
  } else if (hasDot) {
    if (/^\d*\.\d+$/.test(numeric)) {
      const parts = numeric.split('.');
      intPart = parts[0] && parts[0].length > 0 ? parts[0] : '0';
      fracPart = parts[1] ?? '';
    } else if (/^\d{1,3}(?:\.\d{3}){2,}$/.test(numeric)) {
      intPart = numeric.replace(/\./g, '');
      fracPart = '';
    } else {
      throw new RangeError(`Invalid dot-formatted monetary string: ${input}`);
    }
  } else {
    if (!/^\d+$/.test(numeric)) {
      throw new RangeError(`Invalid monetary string: ${input}`);
    }
    intPart = numeric;
    fracPart = '';
  }

  let scaledFrac = '';
  let roundUp = false;
  if (fracPart.length === 0) {
    scaledFrac = '00';
  } else if (fracPart.length === 1) {
    scaledFrac = `${fracPart}0`;
  } else if (fracPart.length === 2) {
    scaledFrac = fracPart;
  } else {
    scaledFrac = fracPart.slice(0, 2);
    const thirdDigit = fracPart.charCodeAt(2) - 48;
    roundUp = thirdDigit >= 5;
  }

  const magnitude = BigInt(intPart) * 100n + BigInt(scaledFrac) + (roundUp ? 1n : 0n);
  const signed = negative ? -magnitude : magnitude;
  return assertBigIntSafeCents(signed, 'parsed cents');
}

interface RemainderBucket {
  index: number;
  share: bigint;
  remainder: bigint;
}

function distributeByLargestRemainder(
  buckets: RemainderBucket[],
  leftover: number
): void {
  const eligible = buckets.filter((b) => b.remainder >= 0n);
  eligible.sort((a, b) => {
    if (a.remainder !== b.remainder) {
      return a.remainder > b.remainder ? -1 : 1;
    }
    return a.index - b.index;
  });
  for (let i = 0; i < leftover; i++) {
    const target = eligible[i];
    if (target === undefined) {
      throw new RangeError('Insufficient eligible buckets for remainder distribution');
    }
    target.share += 1n;
  }
}

function allocateMagnitudeLargestRemainder(
  absTotal: bigint,
  absWeights: readonly bigint[]
): bigint[] {
  let weightSum = 0n;
  for (let i = 0; i < absWeights.length; i++) {
    weightSum += absWeights[i] ?? 0n;
  }
  const buckets: RemainderBucket[] = new Array<RemainderBucket>(absWeights.length);
  let shareSum = 0n;
  for (let i = 0; i < absWeights.length; i++) {
    const weight = absWeights[i] ?? 0n;
    if (weight === 0n) {
      buckets[i] = { index: i, share: 0n, remainder: -1n };
    } else {
      const numerator = absTotal * weight;
      const share = numerator / weightSum;
      const remainder = numerator % weightSum;
      buckets[i] = { index: i, share, remainder };
      shareSum += share;
    }
  }
  const leftover = Number(absTotal - shareSum);
  distributeByLargestRemainder(buckets, leftover);
  return buckets.map((b) => b.share);
}

/**
 * Allocates integer minor units proportionally across weights using exact
 * BigInt Hamilton largest-remainder rounding with ascending-index tie-breaks.
 * Guarantees sum(result) === totalCents.
 */
export function allocateProportionalCents(
  totalCents: number,
  weights: readonly number[]
): number[] {
  const safeTotal = assertSafeIntegerCents(totalCents, 'totalCents');
  const bigWeights: bigint[] = new Array<bigint>(weights.length);
  let hasPositive = false;
  let hasNegative = false;

  for (let i = 0; i < weights.length; i++) {
    const rawWeight = weights[i];
    if (rawWeight === undefined) {
      throw new RangeError(`weights[${i}] must be a safe integer`);
    }
    const safeWeight = assertSafeIntegerCents(rawWeight, `weights[${i}]`);
    const big = BigInt(safeWeight);
    bigWeights[i] = big;
    if (big > 0n) {
      hasPositive = true;
    } else if (big < 0n) {
      hasNegative = true;
    }
  }

  if (weights.length === 0) {
    return [];
  }
  if (safeTotal === 0) {
    return new Array<number>(weights.length).fill(0);
  }

  const bigTotal = BigInt(safeTotal);
  let resultBig: bigint[];

  if (!hasPositive && !hasNegative) {
    const uniform = new Array<bigint>(weights.length).fill(1n);
    const mag = allocateMagnitudeLargestRemainder(absBig(bigTotal), uniform);
    resultBig = bigTotal < 0n ? mag.map((v) => -v) : mag;
  } else if (!(hasPositive && hasNegative)) {
    const absWeights = bigWeights.map((w) => absBig(w));
    const mag = allocateMagnitudeLargestRemainder(absBig(bigTotal), absWeights);
    resultBig = bigTotal < 0n ? mag.map((v) => -v) : mag;
  } else {
    let weightSum = 0n;
    for (let i = 0; i < bigWeights.length; i++) {
      weightSum += bigWeights[i] ?? 0n;
    }
    if (weightSum === 0n) {
      const uniform = new Array<bigint>(weights.length).fill(1n);
      const mag = allocateMagnitudeLargestRemainder(absBig(bigTotal), uniform);
      resultBig = bigTotal < 0n ? mag.map((v) => -v) : mag;
    } else {
      const denom = weightSum > 0n ? weightSum : -weightSum;
      const signedTotal = weightSum > 0n ? bigTotal : -bigTotal;
      const buckets: RemainderBucket[] = new Array<RemainderBucket>(bigWeights.length);
      let shareSum = 0n;

      for (let i = 0; i < bigWeights.length; i++) {
        const weight = bigWeights[i] ?? 0n;
        if (weight === 0n) {
          buckets[i] = { index: i, share: 0n, remainder: -1n };
        } else {
          const numerator = signedTotal * weight;
          let share = numerator / denom;
          let remainder = numerator % denom;
          if (remainder < 0n) {
            share -= 1n;
            remainder += denom;
          }
          buckets[i] = { index: i, share, remainder };
          shareSum += share;
        }
      }

      const leftover = Number(bigTotal - shareSum);
      distributeByLargestRemainder(buckets, leftover);
      resultBig = buckets.map((b) => b.share);
    }
  }

  const out: number[] = new Array<number>(resultBig.length);
  let checkSum = 0n;
  for (let i = 0; i < resultBig.length; i++) {
    const val = resultBig[i] ?? 0n;
    checkSum += val;
    out[i] = assertBigIntSafeCents(val, `allocated[${i}]`);
  }
  if (checkSum !== bigTotal) {
    throw new RangeError(
      `Allocation invariant violated: expected sum ${bigTotal.toString()}, got ${checkSum.toString()}`
    );
  }
  return out;
}

function copyOptionalMetadata(
  target: AllocatedOrderLineItem,
  source: Pick<OrderLineItemInput, 'id' | 'sku' | 'asin' | 'shipmentIndex' | 'category'>
): AllocatedOrderLineItem {
  if (source.id !== undefined) {
    target.id = source.id;
  }
  if (source.sku !== undefined) {
    target.sku = source.sku;
  }
  if (source.asin !== undefined) {
    target.asin = source.asin;
  }
  if (source.shipmentIndex !== undefined) {
    target.shipmentIndex = source.shipmentIndex;
  }
  if (source.category !== undefined) {
    target.category = source.category;
  }
  return target;
}

function cloneAllocatedItem(item: AllocatedOrderLineItem): AllocatedOrderLineItem {
  const cloned: AllocatedOrderLineItem = {
    title: item.title,
    quantity: item.quantity,
    grossAmountCents: assertSafeIntegerCents(item.grossAmountCents, 'grossAmountCents'),
    couponDiscountCents: assertSafeIntegerCents(item.couponDiscountCents, 'couponDiscountCents'),
    netAmountCents: assertSafeIntegerCents(item.netAmountCents, 'netAmountCents'),
    taxAmountCents: assertSafeIntegerCents(item.taxAmountCents, 'taxAmountCents'),
    totalAmountCents: assertSafeIntegerCents(item.totalAmountCents, 'totalAmountCents'),
    taxable: item.taxable,
  };
  return copyOptionalMetadata(cloned, item);
}

/**
 * Allocates order-level coupon discounts and sales tax across line items
 * while preserving exact per-line and order-level integer-cent invariants.
 */
export function allocateOrderItems(
  items: readonly OrderLineItemInput[],
  orderCouponCents = 0,
  orderTaxCents = 0
): AllocatedOrderLineItem[] {
  const safeOrderCoupon = assertSafeIntegerCents(orderCouponCents, 'orderCouponCents');
  const safeOrderTax = assertSafeIntegerCents(orderTaxCents, 'orderTaxCents');

  if (items.length === 0) {
    if (safeOrderCoupon === 0 && safeOrderTax === 0) {
      return [];
    }
    throw new RangeError(
      'Cannot allocate non-zero orderCouponCents or orderTaxCents across zero items'
    );
  }

  const grossList: number[] = new Array<number>(items.length);
  const directList: number[] = new Array<number>(items.length);
  const qtyList: number[] = new Array<number>(items.length);
  const taxableList: boolean[] = new Array<boolean>(items.length);
  const explicitTaxList: Array<number | undefined> = new Array<number | undefined>(items.length);

  let allNonPositive = true;
  let hasNegative = false;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined) {
      throw new RangeError(`items[${i}] is undefined`);
    }
    const gross = assertSafeIntegerCents(item.grossAmountCents, `items[${i}].grossAmountCents`);
    const direct = assertSafeIntegerCents(
      item.directDiscountCents ?? 0,
      `items[${i}].directDiscountCents`
    );
    const qty = item.quantity ?? 1;
    if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) {
      throw new RangeError(`items[${i}].quantity must be a finite positive number`);
    }
    const taxable = item.taxable !== false;
    const explicitTax =
      item.explicitTaxCents === undefined
        ? undefined
        : assertSafeIntegerCents(item.explicitTaxCents, `items[${i}].explicitTaxCents`);
    if (explicitTax !== undefined && !taxable && explicitTax !== 0) {
      throw new RangeError(
        `items[${i}] is marked non-taxable but specifies non-zero explicitTaxCents`
      );
    }

    grossList[i] = gross;
    directList[i] = direct;
    qtyList[i] = qty;
    taxableList[i] = taxable;
    explicitTaxList[i] = explicitTax;

    if (gross > 0) {
      allNonPositive = false;
    }
    if (gross < 0) {
      hasNegative = true;
    }
  }

  const isRefundOrder = allNonPositive && hasNegative;
  const normalizedDirect: number[] = new Array<number>(items.length);
  let normalizedOrderCoupon = safeOrderCoupon;

  if (isRefundOrder) {
    if (safeOrderTax > 0) {
      throw new RangeError('Refund orders cannot have positive orderTaxCents');
    }
    normalizedOrderCoupon = safeOrderCoupon === 0 ? 0 : normalizeZero(-Math.abs(safeOrderCoupon));
    let totalGrossAbs = 0n;
    let totalDirectAbs = 0n;
    for (let i = 0; i < items.length; i++) {
      const gross = grossList[i] ?? 0;
      const direct = directList[i] ?? 0;
      const normDirect = direct === 0 ? 0 : normalizeZero(-Math.abs(direct));
      if (absBig(BigInt(normDirect)) > absBig(BigInt(gross))) {
        throw new RangeError(
          `items[${i}].directDiscountCents magnitude exceeds grossAmountCents magnitude`
        );
      }
      normalizedDirect[i] = normDirect;
      totalGrossAbs += absBig(BigInt(gross));
      totalDirectAbs += absBig(BigInt(normDirect));
    }
    if (totalDirectAbs + absBig(BigInt(normalizedOrderCoupon)) > totalGrossAbs) {
      throw new RangeError(
        'Total refund coupon reversal magnitude exceeds total refund gross magnitude'
      );
    }
  } else {
    if (safeOrderCoupon < 0) {
      throw new RangeError('Purchase orders cannot have negative orderCouponCents');
    }
    let eligibleHeadroom = 0n;
    for (let i = 0; i < items.length; i++) {
      const gross = grossList[i] ?? 0;
      const direct = directList[i] ?? 0;
      if (gross >= 0) {
        if (direct < 0) {
          throw new RangeError(
            `items[${i}].directDiscountCents cannot be negative on a non-negative line`
          );
        }
        if (direct > gross) {
          throw new RangeError(
            `items[${i}].directDiscountCents exceeds items[${i}].grossAmountCents`
          );
        }
        normalizedDirect[i] = direct;
        eligibleHeadroom += BigInt(gross - direct);
      } else {
        const normDirect = direct === 0 ? 0 : normalizeZero(-Math.abs(direct));
        if (absBig(BigInt(normDirect)) > absBig(BigInt(gross))) {
          throw new RangeError(
            `items[${i}].directDiscountCents magnitude exceeds grossAmountCents magnitude`
          );
        }
        normalizedDirect[i] = normDirect;
      }
    }
    if (BigInt(normalizedOrderCoupon) > eligibleHeadroom) {
      throw new RangeError(
        'orderCouponCents exceeds eligible positive net headroom across order items'
      );
    }
  }

  const preOrderNet: number[] = new Array<number>(items.length);
  for (let i = 0; i < items.length; i++) {
    const gross = grossList[i] ?? 0;
    const direct = normalizedDirect[i] ?? 0;
    preOrderNet[i] = assertBigIntSafeCents(BigInt(gross) - BigInt(direct), `preOrderNet[${i}]`);
  }

  const couponWeights = isRefundOrder
    ? preOrderNet
    : preOrderNet.map((n) => (n > 0 ? n : 0));
  const orderCouponShares = allocateProportionalCents(normalizedOrderCoupon, couponWeights);

  const couponList: number[] = new Array<number>(items.length);
  const netList: number[] = new Array<number>(items.length);
  for (let i = 0; i < items.length; i++) {
    const gross = grossList[i] ?? 0;
    const direct = normalizedDirect[i] ?? 0;
    const share = orderCouponShares[i] ?? 0;
    const coupon = assertBigIntSafeCents(BigInt(direct) + BigInt(share), `coupon[${i}]`);
    const net = assertBigIntSafeCents(BigInt(gross) - BigInt(coupon), `net[${i}]`);
    couponList[i] = coupon;
    netList[i] = net;
  }

  let explicitTaxSum = 0n;
  const taxList: number[] = new Array<number>(items.length).fill(0);
  for (let i = 0; i < items.length; i++) {
    const explicit = explicitTaxList[i];
    if (explicit !== undefined) {
      taxList[i] = explicit;
      explicitTaxSum += BigInt(explicit);
    }
  }

  const remainingTax = assertBigIntSafeCents(
    BigInt(safeOrderTax) - explicitTaxSum,
    'remainingOrderTaxCents'
  );

  if (remainingTax !== 0) {
    let eligibleIndices: number[] = [];
    for (let i = 0; i < items.length; i++) {
      if (taxableList[i] === true && explicitTaxList[i] === undefined && (netList[i] ?? 0) !== 0) {
        eligibleIndices.push(i);
      }
    }
    if (eligibleIndices.length === 0) {
      for (let i = 0; i < items.length; i++) {
        if (taxableList[i] === true && explicitTaxList[i] === undefined) {
          eligibleIndices.push(i);
        }
      }
    }
    if (eligibleIndices.length === 0) {
      for (let i = 0; i < items.length; i++) {
        if (taxableList[i] === true) {
          eligibleIndices.push(i);
        }
      }
    }
    if (eligibleIndices.length === 0) {
      throw new RangeError(
        `Cannot allocate remaining tax of ${remainingTax} cents when no taxable items exist`
      );
    }

    const baseWeights = eligibleIndices.map((idx) => netList[idx] ?? 0);
    const hasPosNet = baseWeights.some((w) => w > 0);
    const hasNegNet = baseWeights.some((w) => w < 0);
    let chosenWeights = baseWeights;

    if (hasPosNet && hasNegNet) {
      const signedBase = sumBig(baseWeights);
      const absBase = absBig(signedBase);
      const absRem = absBig(BigInt(remainingTax));
      if (absBase === 0n || absRem * 100n > absBase * 30n) {
        chosenWeights = baseWeights.map((w) => Math.abs(w));
      }
    }

    const taxShares = allocateProportionalCents(remainingTax, chosenWeights);
    for (let k = 0; k < eligibleIndices.length; k++) {
      const idx = eligibleIndices[k];
      if (idx === undefined) {
        continue;
      }
      taxList[idx] = assertBigIntSafeCents(
        BigInt(taxList[idx] ?? 0) + BigInt(taxShares[k] ?? 0),
        `tax[${idx}]`
      );
    }
  }

  let taxCheckSum = 0n;
  const allocated: AllocatedOrderLineItem[] = new Array<AllocatedOrderLineItem>(items.length);
  for (let i = 0; i < items.length; i++) {
    const source = items[i];
    if (source === undefined) {
      throw new RangeError(`items[${i}] is undefined`);
    }
    const gross = grossList[i] ?? 0;
    const coupon = couponList[i] ?? 0;
    const net = netList[i] ?? 0;
    const tax = taxList[i] ?? 0;
    const total = assertBigIntSafeCents(BigInt(net) + BigInt(tax), `total[${i}]`);
    taxCheckSum += BigInt(tax);

    if (net !== gross - coupon) {
      throw new RangeError(`items[${i}] violated net invariant`);
    }
    if (total !== net + tax) {
      throw new RangeError(`items[${i}] violated total invariant`);
    }

    const row: AllocatedOrderLineItem = {
      title: source.title,
      quantity: qtyList[i] ?? 1,
      grossAmountCents: gross,
      couponDiscountCents: coupon,
      netAmountCents: net,
      taxAmountCents: tax,
      totalAmountCents: total,
      taxable: taxableList[i] ?? true,
    };
    allocated[i] = copyOptionalMetadata(row, source);
  }

  if (taxCheckSum !== BigInt(safeOrderTax)) {
    throw new RangeError(
      `Tax invariant violated: expected sum ${safeOrderTax}, got ${taxCheckSum.toString()}`
    );
  }

  return allocated;
}

function isAllocatedLineItem(
  item: AllocatedOrderLineItem | OrderLineItemInput
): item is AllocatedOrderLineItem {
  return (
    'netAmountCents' in item &&
    'taxAmountCents' in item &&
    'totalAmountCents' in item
  );
}

function normalizeItemsForReconcile(
  items: readonly (AllocatedOrderLineItem | OrderLineItemInput)[],
  options: ReconcileShipmentOptions | undefined
): AllocatedOrderLineItem[] {
  if (items.length === 0) {
    throw new RangeError('items must be non-empty');
  }
  const first = items[0];
  if (first === undefined) {
    throw new RangeError('items must be non-empty');
  }
  const firstAllocated = isAllocatedLineItem(first);
  for (let i = 1; i < items.length; i++) {
    const item = items[i];
    if (item === undefined || isAllocatedLineItem(item) !== firstAllocated) {
      throw new RangeError('Cannot mix raw and pre-allocated items in reconcileShipmentCharges');
    }
  }

  if (firstAllocated) {
    return items.map((raw, i) => {
      const item = raw as AllocatedOrderLineItem;
      const cloned = cloneAllocatedItem(item);
      if (cloned.netAmountCents !== cloned.grossAmountCents - cloned.couponDiscountCents) {
        throw new RangeError(`Pre-allocated items[${i}] violated netAmountCents invariant`);
      }
      if (cloned.totalAmountCents !== cloned.netAmountCents + cloned.taxAmountCents) {
        throw new RangeError(`Pre-allocated items[${i}] violated totalAmountCents invariant`);
      }
      return cloned;
    });
  }

  return allocateOrderItems(
    items as readonly OrderLineItemInput[],
    options?.orderCouponCents ?? 0,
    options?.orderTaxCents ?? 0
  );
}

function computeGroupSums(group: readonly AllocatedOrderLineItem[]): {
  subtotal: bigint;
  coupon: bigint;
  net: bigint;
  tax: bigint;
  total: bigint;
} {
  let subtotal = 0n;
  let coupon = 0n;
  let net = 0n;
  let tax = 0n;
  let total = 0n;
  for (let i = 0; i < group.length; i++) {
    const item = group[i];
    if (item === undefined) {
      continue;
    }
    subtotal += BigInt(item.grossAmountCents);
    coupon += BigInt(item.couponDiscountCents);
    net += BigInt(item.netAmountCents);
    tax += BigInt(item.taxAmountCents);
    total += BigInt(item.totalAmountCents);
  }
  return { subtotal, coupon, net, tax, total };
}

function applyGiftCardToGroup(
  items: AllocatedOrderLineItem[],
  giftCardAppliedCents: number
): AllocatedOrderLineItem[] {
  if (giftCardAppliedCents === 0) {
    return items;
  }
  const totalWeights = items.map((it) => (it.totalAmountCents > 0 ? it.totalAmountCents : 0));
  const hasPositiveTotal = totalWeights.some((w) => w > 0);
  const netWeights = hasPositiveTotal
    ? totalWeights
    : items.map((it) => (it.netAmountCents > 0 ? it.netAmountCents : 0));
  const hasPositiveNet = netWeights.some((w) => w > 0);
  const chosenWeights = hasPositiveNet
    ? netWeights
    : items.map(() => 1);

  const gcShares = allocateProportionalCents(giftCardAppliedCents, chosenWeights);
  return items.map((item, i) => {
    const share = gcShares[i] ?? 0;
    const coupon = assertBigIntSafeCents(
      BigInt(item.couponDiscountCents) + BigInt(share),
      `giftCardCoupon[${i}]`
    );
    const net = assertBigIntSafeCents(
      BigInt(item.grossAmountCents) - BigInt(coupon),
      `giftCardNet[${i}]`
    );
    const total = assertBigIntSafeCents(
      BigInt(net) + BigInt(item.taxAmountCents),
      `giftCardTotal[${i}]`
    );
    return copyOptionalMetadata(
      {
        title: item.title,
        quantity: item.quantity,
        grossAmountCents: item.grossAmountCents,
        couponDiscountCents: coupon,
        netAmountCents: net,
        taxAmountCents: item.taxAmountCents,
        totalAmountCents: total,
        taxable: item.taxable,
      },
      item
    );
  });
}

function adjustGroupTaxOrNetToCharge(
  items: AllocatedOrderLineItem[],
  chargeAmountCents: number,
  maxTaxToleranceCents: number
): AllocatedOrderLineItem[] {
  const sums = computeGroupSums(items);
  const exactTax = assertBigIntSafeCents(BigInt(chargeAmountCents) - sums.net, 'exactShipmentTax');
  const currentTax = assertBigIntSafeCents(sums.tax, 'currentShipmentTax');
  const diff = assertBigIntSafeCents(BigInt(exactTax) - BigInt(currentTax), 'shipmentTaxDiff');
  if (diff === 0) {
    return items;
  }

  let taxableIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item !== undefined && item.taxable && item.netAmountCents !== 0) {
      taxableIndices.push(i);
    }
  }
  if (taxableIndices.length === 0) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item !== undefined && item.taxable) {
        taxableIndices.push(i);
      }
    }
  }

  const next = items.map(cloneAllocatedItem);
  if (taxableIndices.length > 0 && Math.abs(diff) <= maxTaxToleranceCents) {
    const weights = taxableIndices.map((idx) => next[idx]?.netAmountCents ?? 0);
    const hasPos = weights.some((w) => w > 0);
    const hasNeg = weights.some((w) => w < 0);
    let chosenWeights = weights;
    if (hasPos && hasNeg) {
      const absBase = absBig(sumBig(weights));
      if (absBase === 0n || absBig(BigInt(exactTax)) * 100n > absBase * 30n) {
        chosenWeights = weights.map((w) => Math.abs(w));
      }
    }
    const taxShares = allocateProportionalCents(exactTax, chosenWeights);
    for (let i = 0; i < next.length; i++) {
      const item = next[i];
      if (item !== undefined) {
        item.taxAmountCents = 0;
      }
    }
    for (let k = 0; k < taxableIndices.length; k++) {
      const idx = taxableIndices[k];
      const item = idx === undefined ? undefined : next[idx];
      if (item !== undefined) {
        item.taxAmountCents = taxShares[k] ?? 0;
      }
    }
    for (let i = 0; i < next.length; i++) {
      const item = next[i];
      if (item !== undefined) {
        item.totalAmountCents = assertBigIntSafeCents(
          BigInt(item.netAmountCents) + BigInt(item.taxAmountCents),
          `adjustedTotal[${i}]`
        );
      }
    }
    return next;
  }

  const netAdjustWeights = next.map((it) => (it.netAmountCents !== 0 ? Math.abs(it.netAmountCents) : 0));
  const couponAdjust = allocateProportionalCents(-diff, netAdjustWeights);
  for (let i = 0; i < next.length; i++) {
    const item = next[i];
    if (item === undefined) {
      continue;
    }
    item.couponDiscountCents = assertBigIntSafeCents(
      BigInt(item.couponDiscountCents) + BigInt(couponAdjust[i] ?? 0),
      `adjustedCoupon[${i}]`
    );
    item.netAmountCents = assertBigIntSafeCents(
      BigInt(item.grossAmountCents) - BigInt(item.couponDiscountCents),
      `adjustedNet[${i}]`
    );
    item.totalAmountCents = assertBigIntSafeCents(
      BigInt(item.netAmountCents) + BigInt(item.taxAmountCents),
      `adjustedTotal[${i}]`
    );
  }
  return next;
}

function tryMatchShipmentIndex(
  allocated: readonly AllocatedOrderLineItem[],
  charges: readonly number[],
  giftCardCents: number
): Array<{ items: AllocatedOrderLineItem[]; giftCardApplied: number }> | null {
  const k = charges.length;
  const distinctSet = new Set<number>();
  for (let i = 0; i < allocated.length; i++) {
    const idx = allocated[i]?.shipmentIndex;
    if (idx === undefined || !Number.isSafeInteger(idx)) {
      return null;
    }
    distinctSet.add(idx);
  }
  if (distinctSet.size !== k) {
    return null;
  }
  const distinct = Array.from(distinctSet).sort((a, b) => a - b);
  const firstIdx = distinct[0];
  if (firstIdx !== 0 && firstIdx !== 1) {
    return null;
  }
  for (let i = 0; i < distinct.length; i++) {
    if (distinct[i] !== firstIdx + i) {
      return null;
    }
  }

  const groups: AllocatedOrderLineItem[][] = Array.from({ length: k }, () => []);
  const groupTotals: bigint[] = new Array<bigint>(k).fill(0n);
  for (let i = 0; i < allocated.length; i++) {
    const item = allocated[i];
    if (item === undefined || item.shipmentIndex === undefined) {
      return null;
    }
    const g = item.shipmentIndex - firstIdx;
    groups[g]?.push(cloneAllocatedItem(item));
    groupTotals[g] = (groupTotals[g] ?? 0n) + BigInt(item.totalAmountCents);
  }

  const isEdgeAllowed = (g: number, c: number): boolean => {
    const gap = (groupTotals[g] ?? 0n) - BigInt(charges[c] ?? 0);
    if (giftCardCents === 0) {
      return absBig(gap) <= BigInt(TAX_ROUNDING_TOLERANCE_CENTS);
    }
    return gap >= -BigInt(TAX_ROUNDING_TOLERANCE_CENTS);
  };

  const edgeCost = (g: number, c: number): bigint => {
    const gap = (groupTotals[g] ?? 0n) - BigInt(charges[c] ?? 0);
    if (giftCardCents === 0) {
      return absBig(gap);
    }
    return gap < 0n ? absBig(gap) + 100n : 0n;
  };

  let chargeToGroup: number[] | null = null;

  let identityValid = true;
  for (let c = 0; c < k; c++) {
    if (!isEdgeAllowed(c, c)) {
      identityValid = false;
      break;
    }
  }
  if (identityValid) {
    chargeToGroup = Array.from({ length: k }, (_, c) => c);
  } else if (k <= BIJECTION_DP_MAX_GROUPS) {
    const size = 1 << k;
    const INF = 10n ** 18n;
    const dp: bigint[] = new Array<bigint>(size).fill(INF);
    const prevGroup: number[] = new Array<number>(size).fill(-1);
    dp[0] = 0n;

    for (let mask = 0; mask < size; mask++) {
      const baseCost = dp[mask];
      if (baseCost === undefined || baseCost === INF) {
        continue;
      }
      let c = 0;
      let tmp = mask;
      while (tmp > 0) {
        c += tmp & 1;
        tmp >>= 1;
      }
      if (c >= k) {
        continue;
      }
      for (let g = 0; g < k; g++) {
        if ((mask & (1 << g)) !== 0) {
          continue;
        }
        if (!isEdgeAllowed(g, c)) {
          continue;
        }
        const nextMask = mask | (1 << g);
        const candidate = baseCost + edgeCost(g, c);
        if (candidate < (dp[nextMask] ?? INF)) {
          dp[nextMask] = candidate;
          prevGroup[nextMask] = g;
        }
      }
    }

    const fullMask = size - 1;
    if ((dp[fullMask] ?? INF) < INF) {
      chargeToGroup = new Array<number>(k).fill(0);
      let mask = fullMask;
      for (let c = k - 1; c >= 0; c--) {
        const g = prevGroup[mask] ?? -1;
        if (g < 0) {
          chargeToGroup = null;
          break;
        }
        chargeToGroup[c] = g;
        mask ^= 1 << g;
      }
    }
  } else {
    const used = new Array<boolean>(k).fill(false);
    const mapping = new Array<number>(k).fill(-1);
    let ok = true;
    for (let c = 0; c < k; c++) {
      let bestG = -1;
      let bestCost = 10n ** 18n;
      for (let g = 0; g < k; g++) {
        if (used[g] === true || !isEdgeAllowed(g, c)) {
          continue;
        }
        const cost = edgeCost(g, c);
        if (cost < bestCost) {
          bestCost = cost;
          bestG = g;
        }
      }
      if (bestG < 0) {
        ok = false;
        break;
      }
      used[bestG] = true;
      mapping[c] = bestG;
    }
    if (ok) {
      chargeToGroup = mapping;
    }
  }

  if (chargeToGroup === null) {
    return null;
  }

  const positiveGaps: number[] = new Array<number>(k).fill(0);
  let hasNegativeGap = false;
  for (let c = 0; c < k; c++) {
    const g = chargeToGroup[c] ?? 0;
    const gap = assertBigIntSafeCents((groupTotals[g] ?? 0n) - BigInt(charges[c] ?? 0), 'gap');
    if (gap < 0) {
      hasNegativeGap = true;
      positiveGaps[c] = 0;
    } else {
      positiveGaps[c] = gap;
    }
  }

  const giftCardByCharge =
    giftCardCents === 0
      ? new Array<number>(k).fill(0)
      : hasNegativeGap
        ? allocateProportionalCents(giftCardCents, positiveGaps)
        : positiveGaps;

  const matched: Array<{ items: AllocatedOrderLineItem[]; giftCardApplied: number }> = [];
  for (let c = 0; c < k; c++) {
    const g = chargeToGroup[c] ?? 0;
    const baseItems = groups[g] ?? [];
    const gcApplied = giftCardByCharge[c] ?? 0;
    const afterGc = applyGiftCardToGroup(baseItems, gcApplied);
    const finalized = adjustGroupTaxOrNetToCharge(
      afterGc,
      charges[c] ?? 0,
      TAX_ROUNDING_TOLERANCE_CENTS
    );
    matched.push({ items: finalized, giftCardApplied: gcApplied });
  }
  return matched;
}

function trySubsetSumPartition(
  allocated: readonly AllocatedOrderLineItem[],
  charges: readonly number[]
): AllocatedOrderLineItem[][] | null {
  const n = allocated.length;
  const k = charges.length;
  if (n > SUBSET_SUM_MAX_ITEMS || n < k) {
    return null;
  }

  const sortedIndices = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const absA = Math.abs(allocated[a]?.totalAmountCents ?? 0);
    const absB = Math.abs(allocated[b]?.totalAmountCents ?? 0);
    if (absA !== absB) {
      return absB - absA;
    }
    return a - b;
  });

  const allPositiveItems = allocated.every((it) => it.totalAmountCents >= 0);
  const allPositiveCharges = charges.every((c) => c >= 0);
  const pruneUpperBound = allPositiveItems && allPositiveCharges;
  const tol = BigInt(TAX_ROUNDING_TOLERANCE_CENTS);

  const groupSums: bigint[] = new Array<bigint>(k).fill(0n);
  const groupCounts: number[] = new Array<number>(k).fill(0);
  const assignment: number[] = new Array<number>(n).fill(-1);

  let bestAssignment: number[] | null = null;
  let bestTotalDiff = 10n ** 18n;
  let nodesVisited = 0;

  const dfs = (pos: number, emptyGroups: number): void => {
    if (nodesVisited >= SUBSET_SUM_MAX_NODES || bestTotalDiff === 0n) {
      return;
    }
    nodesVisited++;

    const remaining = n - pos;
    if (remaining < emptyGroups) {
      return;
    }

    if (pos === n) {
      let totalDiff = 0n;
      for (let g = 0; g < k; g++) {
        const diff = absBig((groupSums[g] ?? 0n) - BigInt(charges[g] ?? 0));
        if (diff > tol) {
          return;
        }
        totalDiff += diff;
      }
      if (totalDiff < bestTotalDiff) {
        bestTotalDiff = totalDiff;
        bestAssignment = assignment.slice();
      }
      return;
    }

    const itemIdx = sortedIndices[pos] ?? 0;
    const itemTotal = BigInt(allocated[itemIdx]?.totalAmountCents ?? 0);

    for (let g = 0; g < k; g++) {
      if (pruneUpperBound && (groupSums[g] ?? 0n) + itemTotal > BigInt(charges[g] ?? 0) + tol) {
        continue;
      }
      let duplicateEmpty = false;
      if ((groupCounts[g] ?? 0) === 0) {
        for (let prev = 0; prev < g; prev++) {
          if ((groupCounts[prev] ?? 0) === 0 && charges[prev] === charges[g]) {
            duplicateEmpty = true;
            break;
          }
        }
      }
      if (duplicateEmpty) {
        continue;
      }

      const wasEmpty = (groupCounts[g] ?? 0) === 0;
      assignment[itemIdx] = g;
      groupSums[g] = (groupSums[g] ?? 0n) + itemTotal;
      groupCounts[g] = (groupCounts[g] ?? 0) + 1;

      dfs(pos + 1, wasEmpty ? emptyGroups - 1 : emptyGroups);

      groupCounts[g] = (groupCounts[g] ?? 0) - 1;
      groupSums[g] = (groupSums[g] ?? 0n) - itemTotal;
      assignment[itemIdx] = -1;

      if (bestTotalDiff === 0n || nodesVisited >= SUBSET_SUM_MAX_NODES) {
        return;
      }
    }
  };

  dfs(0, k);
  if (bestAssignment === null) {
    return null;
  }

  const chosen: number[] = bestAssignment;
  const subsets: AllocatedOrderLineItem[][] = Array.from({ length: k }, () => []);
  for (let i = 0; i < n; i++) {
    const g = chosen[i] ?? 0;
    const item = allocated[i];
    if (item !== undefined) {
      subsets[g]?.push(cloneAllocatedItem(item));
    }
  }
  return subsets.map((group, c) =>
    adjustGroupTaxOrNetToCharge(group, charges[c] ?? 0, TAX_ROUNDING_TOLERANCE_CENTS)
  );
}

function buildProportionalSplit(
  allocated: readonly AllocatedOrderLineItem[],
  charges: readonly number[],
  giftCardCents: number
): Array<{ items: AllocatedOrderLineItem[]; giftCardApplied: number }> {
  const k = charges.length;
  const chargeWeights = charges.map((c) => Math.abs(c));
  const groups: AllocatedOrderLineItem[][] = Array.from({ length: k }, () => []);

  for (let i = 0; i < allocated.length; i++) {
    const item = allocated[i];
    if (item === undefined) {
      continue;
    }
    const grossSplits = allocateProportionalCents(item.grossAmountCents, chargeWeights);
    const couponSplits = allocateProportionalCents(item.couponDiscountCents, chargeWeights);
    const taxSplits = allocateProportionalCents(item.taxAmountCents, chargeWeights);

    for (let c = 0; c < k; c++) {
      const gross = grossSplits[c] ?? 0;
      const coupon = couponSplits[c] ?? 0;
      const tax = taxSplits[c] ?? 0;
      const net = assertBigIntSafeCents(BigInt(gross) - BigInt(coupon), `splitNet[${i}][${c}]`);
      const total = assertBigIntSafeCents(BigInt(net) + BigInt(tax), `splitTotal[${i}][${c}]`);
      groups[c]?.push(
        copyOptionalMetadata(
          {
            title: item.title,
            quantity: item.quantity,
            grossAmountCents: gross,
            couponDiscountCents: coupon,
            netAmountCents: net,
            taxAmountCents: tax,
            totalAmountCents: total,
            taxable: item.taxable,
          },
          item
        )
      );
    }
  }

  const gcByCharge =
    giftCardCents === 0
      ? new Array<number>(k).fill(0)
      : allocateProportionalCents(
          giftCardCents,
          groups.map((group) => {
            const sum = computeGroupSums(group).total;
            return sum > 0n ? assertBigIntSafeCents(sum, 'groupTotalWeight') : 0;
          })
        );

  const afterGcGroups = groups.map((group, c) =>
    applyGiftCardToGroup(group, gcByCharge[c] ?? 0)
  );

  const allWithinTaxTol = afterGcGroups.every((group, c) => {
    const diff = BigInt(charges[c] ?? 0) - computeGroupSums(group).total;
    const hasTaxable = group.some((it) => it.taxable);
    return hasTaxable && absBig(diff) <= BigInt(TAX_ROUNDING_TOLERANCE_CENTS);
  });

  const maxTaxTol = allWithinTaxTol ? TAX_ROUNDING_TOLERANCE_CENTS : -1;
  return afterGcGroups.map((group, c) => ({
    items: adjustGroupTaxOrNetToCharge(group, charges[c] ?? 0, maxTaxTol),
    giftCardApplied: gcByCharge[c] ?? 0,
  }));
}

function buildReceipt(
  items: AllocatedOrderLineItem[],
  chargeAmountCents: number,
  giftCardAppliedCents: number,
  strategy: ReconcileStrategy,
  splitIndex: number,
  splitCount: number,
  options: ReconcileShipmentOptions | undefined
): ReconciledShipmentReceipt {
  const sums = computeGroupSums(items);
  const chargeBig = BigInt(chargeAmountCents);
  if (sums.total !== chargeBig) {
    throw new RangeError(
      `Reconciled receipt ${splitIndex}/${splitCount} total ${sums.total.toString()} does not equal charge ${chargeAmountCents}`
    );
  }
  const baseId = options?.orderId ?? 'ORDER';
  const receiptId = splitCount === 1 ? baseId : `${baseId}-S${splitIndex}`;

  const receipt: ReconciledShipmentReceipt = {
    receiptId,
    splitIndex,
    splitCount,
    chargeAmountCents,
    subtotalCents: assertBigIntSafeCents(sums.subtotal, 'subtotalCents'),
    couponDiscountCents: assertBigIntSafeCents(sums.coupon, 'couponDiscountCents'),
    netSubtotalCents: assertBigIntSafeCents(sums.net, 'netSubtotalCents'),
    taxAmountCents: assertBigIntSafeCents(sums.tax, 'taxAmountCents'),
    giftCardAppliedCents,
    strategy,
    items,
  };

  const chargeDate = options?.chargeDates?.[splitIndex - 1];
  if (chargeDate !== undefined) {
    receipt.chargeDate = chargeDate;
  }
  if (options?.cardLast4 !== undefined) {
    receipt.cardLast4 = options.cardLast4;
  }
  if (options?.currency !== undefined) {
    receipt.currency = options.currency;
  }
  return receipt;
}

/**
 * Reconciles itemized order lines against one or more bank card charges to
 * the exact cent using single_charge, shipment_index, subset_sum, or
 * proportional_split strategies.
 */
export function reconcileShipmentCharges(
  items: readonly (AllocatedOrderLineItem | OrderLineItemInput)[],
  shipmentChargesCents: readonly number[],
  options?: ReconcileShipmentOptions
): ReconciledShipmentReceipt[] {
  if (shipmentChargesCents.length === 0) {
    throw new RangeError('shipmentChargesCents must be non-empty');
  }

  const charges: number[] = new Array<number>(shipmentChargesCents.length);
  let chargesSum = 0n;
  for (let i = 0; i < shipmentChargesCents.length; i++) {
    const raw = shipmentChargesCents[i];
    if (raw === undefined) {
      throw new RangeError(`shipmentChargesCents[${i}] is undefined`);
    }
    const safe = assertSafeIntegerCents(raw, `shipmentChargesCents[${i}]`);
    charges[i] = safe;
    chargesSum += BigInt(safe);
  }

  if (options?.chargeDates !== undefined && options.chargeDates.length !== charges.length) {
    throw new RangeError(
      `chargeDates length (${options.chargeDates.length}) must match shipmentChargesCents length (${charges.length})`
    );
  }

  const giftCardCents = assertSafeIntegerCents(options?.giftCardCents ?? 0, 'giftCardCents');
  if (giftCardCents < 0) {
    throw new RangeError('giftCardCents must be non-negative');
  }

  const allocated = normalizeItemsForReconcile(items, options);
  const allocatedSum = computeGroupSums(allocated).total;
  const expectedChargesSum = allocatedSum - BigInt(giftCardCents);
  if (expectedChargesSum !== chargesSum) {
    throw new RangeError(
      `Unbalanced charges: items total ${allocatedSum.toString()} minus gift card ${giftCardCents} equals ${expectedChargesSum.toString()}, but shipment charges sum to ${chargesSum.toString()}`
    );
  }

  const k = charges.length;
  if (k === 1) {
    const onlyCharge = charges[0] ?? 0;
    const adjusted = applyGiftCardToGroup(allocated.map(cloneAllocatedItem), giftCardCents);
    return [buildReceipt(adjusted, onlyCharge, giftCardCents, 'single_charge', 1, 1, options)];
  }

  const byIndex = tryMatchShipmentIndex(allocated, charges, giftCardCents);
  if (byIndex !== null) {
    return byIndex.map((group, i) =>
      buildReceipt(
        group.items,
        charges[i] ?? 0,
        group.giftCardApplied,
        'shipment_index',
        i + 1,
        k,
        options
      )
    );
  }

  if (giftCardCents === 0) {
    const bySubset = trySubsetSumPartition(allocated, charges);
    if (bySubset !== null) {
      return bySubset.map((group, i) =>
        buildReceipt(group, charges[i] ?? 0, 0, 'subset_sum', i + 1, k, options)
      );
    }
  }

  const byProp = buildProportionalSplit(allocated, charges, giftCardCents);
  return byProp.map((group, i) =>
    buildReceipt(
      group.items,
      charges[i] ?? 0,
      group.giftCardApplied,
      'proportional_split',
      i + 1,
      k,
      options
    )
  );
}
