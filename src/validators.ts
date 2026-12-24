import { assertSafeIntegerCents } from './allocate.ts';

export type ValidationSeverity = 'error' | 'warning';

export interface ValidationIssue {
  code: string;
  severity: ValidationSeverity;
  message: string;
  row?: number;
  column?: string;
  chunkIndex?: number;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  rowCount: number;
  stats: Record<string, number | string>;
}

export const QBO_3COL_HEADERS = ['Date', 'Description', 'Amount'] as const;

export const QBO_4COL_HEADERS = ['Date', 'Description', 'Credit', 'Debit'] as const;

export const XERO_BILLS_HEADERS = [
  '*ContactName',
  '*InvoiceNumber',
  '*InvoiceDate',
  '*DueDate',
  'InventoryItemCode',
  '*Description',
  '*Quantity',
  '*UnitAmount',
  'Discount',
  '*AccountCode',
  '*TaxType',
  'TaxAmount',
  'Currency',
] as const;

export const DATEV_EXTF_HEADERS = [
  'Umsatz (ohne Soll/Haben-Kz)',
  'Soll/Haben-Kz',
  'WKZ Umsatz',
  'Kurs',
  'Basis-Umsatz',
  'WKZ Basis-Umsatz',
  'Konto',
  'Gegenkonto (ohne BU-Schl\u00fcssel)',
  'BU-Schl\u00fcssel',
  'Belegdatum',
  'Belegfeld 1',
  'Belegfeld 2',
  'Skonto',
  'Buchungstext',
  'Postensperre',
  'Diverse Adressnummer',
  'Gesch\u00e4ftspartnerbank',
  'Sachverhalt',
  'Zinssperre',
  'Beleglink',
] as const;

export const SCHEDULE_C_HEADERS = [
  'ChargeDate',
  'OrderDate',
  'Vendor',
  'Channel',
  'Marketplace',
  'Currency',
  'CardLast4',
  'DocumentId',
  'SplitPart',
  'ReconciliationStatus',
  'ItemSKU',
  'ItemDescription',
  'Quantity',
  'ItemGross',
  'CouponDiscount',
  'ItemNet',
  'AllocatedTax',
  'LineTotal',
  'SuggestedTaxCategory',
  'PdfFilename',
] as const;

function makeResult(
  issues: ValidationIssue[],
  rowCount: number,
  stats: Record<string, number | string>
): ValidationResult {
  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    rowCount,
    stats,
  };
}

function addIssue(
  issues: ValidationIssue[],
  severity: ValidationSeverity,
  code: string,
  message: string,
  meta?: { row?: number; column?: string; chunkIndex?: number }
): void {
  const issue: ValidationIssue = { code, severity, message };
  if (meta?.row !== undefined) {
    issue.row = meta.row;
  }
  if (meta?.column !== undefined) {
    issue.column = meta.column;
  }
  if (meta?.chunkIndex !== undefined) {
    issue.chunkIndex = meta.chunkIndex;
  }
  issues.push(issue);
}

/**
 * RFC-4180 CSV parser that strips a leading UTF-8 BOM, supports quoted fields
 * with doubled quotes and embedded newlines, handles CRLF/LF/CR endings, and
 * omits a trailing empty row produced by a final newline.
 */
export function parseCsvRows(csvText: string, delimiter = ','): string[][] {
  if (delimiter.length !== 1) {
    throw new RangeError(`delimiter must be a single character, received "${delimiter}"`);
  }
  const source = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText;
  if (source.length === 0) {
    return [];
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length > 0) {
        throw new RangeError(`Unexpected quote inside unquoted field at index ${i}`);
      }
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (source[i + 1] === '\n') {
        i++;
      }
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new RangeError('Unterminated quoted field in CSV input');
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  while (rows.length > 0) {
    const last = rows[rows.length - 1];
    if (last !== undefined && last.length === 1 && last[0] === '') {
      rows.pop();
    } else {
      break;
    }
  }

  return rows;
}

function safeParseCsv(
  csvText: string,
  delimiter: string,
  issues: ValidationIssue[],
  codePrefix: string,
  chunkIndex?: number
): string[][] | null {
  try {
    return parseCsvRows(csvText, delimiter);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addIssue(issues, 'error', `${codePrefix}_PARSE_ERROR`, message, { chunkIndex });
    return null;
  }
}

function arraysEqual(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      return false;
    }
  }
  return true;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maxDay = daysInMonth[month - 1];
  return maxDay !== undefined && day <= maxDay;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function parsePlainDecimalCents(raw: string, allowNegative: boolean): bigint | null {
  const pattern = allowNegative ? /^-?\d+(?:\.\d{1,2})?$/ : /^\d+(?:\.\d{1,2})?$/;
  if (!pattern.test(raw)) {
    return null;
  }
  const negative = raw.startsWith('-');
  const unsigned = negative ? raw.slice(1) : raw;
  const parts = unsigned.split('.');
  const intPart = parts[0] ?? '0';
  const fracRaw = parts[1] ?? '';
  const frac = fracRaw.length === 0 ? '00' : fracRaw.length === 1 ? `${fracRaw}0` : fracRaw;
  const value = BigInt(intPart) * 100n + BigInt(frac);
  return negative ? -value : value;
}

function parseUnsignedDecimalScaled(raw: string): { value: bigint; scale: number } | null {
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    return null;
  }
  const parts = raw.split('.');
  const intPart = parts[0] ?? '0';
  const fracPart = parts[1] ?? '';
  return {
    value: BigInt(`${intPart}${fracPart}`),
    scale: fracPart.length,
  };
}

function classifyDate(raw: string): 'iso' | 'slash_mdy' | 'slash_dmy' | 'slash_ambiguous' | 'invalid' {
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (isoMatch !== null) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    return isValidCalendarDate(year, month, day) ? 'iso' : 'invalid';
  }
  const slashMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
  if (slashMatch !== null) {
    const first = Number(slashMatch[1]);
    const second = Number(slashMatch[2]);
    const year = Number(slashMatch[3]);
    if (first > 12 && second >= 1 && second <= 12) {
      return isValidCalendarDate(year, second, first) ? 'slash_dmy' : 'invalid';
    }
    if (second > 12 && first >= 1 && first <= 12) {
      return isValidCalendarDate(year, first, second) ? 'slash_mdy' : 'invalid';
    }
    if (first >= 1 && first <= 12 && second >= 1 && second <= 12) {
      const mdyValid = isValidCalendarDate(year, first, second);
      const dmyValid = isValidCalendarDate(year, second, first);
      return mdyValid || dmyValid ? 'slash_ambiguous' : 'invalid';
    }
    return 'invalid';
  }
  return 'invalid';
}

/**
 * Validates a QuickBooks Online 3-column or 4-column bank upload CSV.
 */
export function validateQuickBooksBankCsv(
  csvText: string,
  options?: {
    expectedMode?: '3col' | '4col';
    expectedTotalCents?: number;
    requireSingleCard?: boolean;
  }
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const rows = safeParseCsv(csvText, ',', issues, 'QBO');
  if (rows === null) {
    return makeResult(issues, 0, { mode: 'unknown' });
  }
  if (rows.length === 0) {
    addIssue(issues, 'error', 'QBO_EMPTY_CSV', 'CSV input contains no header row');
    return makeResult(issues, 0, { mode: 'unknown' });
  }

  const header = rows[0] ?? [];
  let mode: '3col' | '4col' | null = null;
  if (arraysEqual(header, QBO_3COL_HEADERS)) {
    mode = '3col';
  } else if (arraysEqual(header, QBO_4COL_HEADERS)) {
    mode = '4col';
  }

  if (mode === null) {
    addIssue(
      issues,
      'error',
      'QBO_INVALID_HEADERS',
      `Expected QuickBooks header ${JSON.stringify(QBO_3COL_HEADERS)} or ${JSON.stringify(QBO_4COL_HEADERS)}, got ${JSON.stringify(header)}`,
      { row: 1 }
    );
    return makeResult(issues, Math.max(0, rows.length - 1), { mode: 'invalid' });
  }

  if (options?.expectedMode !== undefined && mode !== options.expectedMode) {
    addIssue(
      issues,
      'error',
      'QBO_MODE_MISMATCH',
      `Expected ${options.expectedMode} header format, got ${mode}`,
      { row: 1 }
    );
  }

  const requireSingleCard = options?.requireSingleCard !== false;
  const distinctCards = new Set<string>();
  let seenIso = false;
  let seenSlash = false;
  let seenMdy = false;
  let seenDmy = false;
  let totalSignedCents = 0n;
  const expectedColCount = mode === '3col' ? 3 : 4;
  const dataRows = rows.slice(1);

  for (let i = 0; i < dataRows.length; i++) {
    const rowNum = i + 2;
    const cols = dataRows[i] ?? [];
    if (cols.length !== expectedColCount) {
      addIssue(
        issues,
        'error',
        'QBO_COLUMN_COUNT_MISMATCH',
        `Expected ${expectedColCount} columns, got ${cols.length}`,
        { row: rowNum }
      );
      continue;
    }

    const dateRaw = cols[0] ?? '';
    const descRaw = cols[1] ?? '';

    const dateKind = classifyDate(dateRaw);
    if (dateKind === 'invalid') {
      addIssue(
        issues,
        'error',
        'QBO_INVALID_DATE',
        `Invalid date "${dateRaw}" (expected MM/DD/YYYY, DD/MM/YYYY, or YYYY-MM-DD)`,
        { row: rowNum, column: 'Date' }
      );
    } else if (dateKind === 'iso') {
      seenIso = true;
    } else {
      seenSlash = true;
      if (dateKind === 'slash_mdy') {
        seenMdy = true;
      } else if (dateKind === 'slash_dmy') {
        seenDmy = true;
      }
    }

    if (descRaw.length > 0 && /^[=+\-@]/.test(descRaw)) {
      addIssue(
        issues,
        'warning',
        'QBO_FORMULA_INJECTION_RISK',
        'Description starts with a spreadsheet formula character without a leading apostrophe',
        { row: rowNum, column: 'Description' }
      );
    }

    const cardMatch = /\bCard\s+(\d{4})\b/i.exec(descRaw);
    if (cardMatch !== null && cardMatch[1] !== undefined) {
      distinctCards.add(cardMatch[1]);
    }

    if (mode === '3col') {
      const amountRaw = cols[2] ?? '';
      const parsed = parsePlainDecimalCents(amountRaw, true);
      if (parsed === null) {
        addIssue(
          issues,
          'error',
          'QBO_INVALID_AMOUNT',
          `Invalid Amount "${amountRaw}" (expected plain ASCII decimal without currency symbols or thousands commas)`,
          { row: rowNum, column: 'Amount' }
        );
      } else {
        totalSignedCents += parsed;
      }
    } else {
      const creditRaw = cols[2] ?? '';
      const debitRaw = cols[3] ?? '';
      const hasCredit = creditRaw.length > 0;
      const hasDebit = debitRaw.length > 0;

      if (!hasCredit && !hasDebit) {
        addIssue(
          issues,
          'error',
          'QBO_EMPTY_AMOUNT_ROW',
          '4-column row must populate either Credit or Debit',
          { row: rowNum }
        );
        continue;
      }
      if (hasCredit && hasDebit) {
        const creditVal = parsePlainDecimalCents(creditRaw, false);
        const debitVal = parsePlainDecimalCents(debitRaw, false);
        if (creditVal === 0n || debitVal === 0n) {
          addIssue(
            issues,
            'error',
            'QBO_ZERO_UNUSED_CELL',
            'Leave the unused Credit or Debit cell blank instead of entering 0.00',
            { row: rowNum }
          );
        }
        addIssue(
          issues,
          'error',
          'QBO_BOTH_CREDIT_AND_DEBIT',
          '4-column row cannot populate both Credit and Debit',
          { row: rowNum }
        );
        continue;
      }

      if (hasCredit) {
        const creditVal = parsePlainDecimalCents(creditRaw, false);
        if (creditVal === null) {
          addIssue(
            issues,
            'error',
            'QBO_INVALID_AMOUNT',
            `Invalid Credit "${creditRaw}" (expected unsigned plain ASCII decimal)`,
            { row: rowNum, column: 'Credit' }
          );
        } else {
          totalSignedCents += creditVal;
        }
      } else {
        const debitVal = parsePlainDecimalCents(debitRaw, false);
        if (debitVal === null) {
          addIssue(
            issues,
            'error',
            'QBO_INVALID_AMOUNT',
            `Invalid Debit "${debitRaw}" (expected unsigned plain ASCII decimal)`,
            { row: rowNum, column: 'Debit' }
          );
        } else {
          totalSignedCents -= debitVal;
        }
      }
    }
  }

  if (seenIso && seenSlash) {
    addIssue(
      issues,
      'error',
      'QBO_MIXED_DATE_FORMATS',
      'CSV mixes ISO YYYY-MM-DD dates with slash-delimited dates'
    );
  }
  if (seenMdy && seenDmy) {
    addIssue(
      issues,
      'error',
      'QBO_MIXED_DATE_FORMATS',
      'CSV mixes contradictory MM/DD/YYYY and DD/MM/YYYY date formats'
    );
  }

  if (requireSingleCard && distinctCards.size > 1) {
    addIssue(
      issues,
      'error',
      'QBO_MIXED_CARD_ACCOUNTS',
      `QuickBooks bank upload contains multiple card accounts: ${Array.from(distinctCards).sort().join(', ')}`
    );
  }

  if (options?.expectedTotalCents !== undefined) {
    const expected = BigInt(assertSafeIntegerCents(options.expectedTotalCents, 'expectedTotalCents'));
    if (totalSignedCents !== expected) {
      addIssue(
        issues,
        'error',
        'QBO_TOTAL_MISMATCH',
        `Expected total ${expected.toString()} cents, got ${totalSignedCents.toString()} cents`
      );
    }
  }

  return makeResult(issues, dataRows.length, {
    mode,
    distinctCards: distinctCards.size,
    totalSignedCents: totalSignedCents.toString(),
  });
}

function describeHeaderDiff(actual: readonly string[], expected: readonly string[]): string {
  const details: string[] = [];
  const maxLen = Math.max(actual.length, expected.length);
  for (let i = 0; i < maxLen; i++) {
    const a = actual[i];
    const e = expected[i];
    if (a !== e) {
      if (a !== undefined && e !== undefined && e.startsWith('*') && a === e.slice(1)) {
        details.push(`column ${i + 1}: missing required "*" prefix on "${a}" (expected "${e}")`);
      } else {
        details.push(`column ${i + 1}: expected ${e ?? '<none>'}, got ${a ?? '<none>'}`);
      }
    }
  }
  return details.join('; ');
}

interface InvoiceHeaderSnapshot {
  invoiceDate: string;
  dueDate: string;
  contactName: string;
  currency: string;
}

const XERO_REQUIRED_COLUMN_INDICES = [0, 1, 2, 3, 5, 6, 7, 9, 10] as const;

/**
 * Validates one or more Xero Bills Import CSV chunks for required asterisked
 * headers, 500-row limits, atomic invoice chunking, exact sub-cent line math,
 * and discount double-deduction risk.
 */
export function validateXeroBillsCsv(
  csvInput: string | readonly string[],
  options?: { maxRowsPerFile?: number }
): ValidationResult {
  const chunks = typeof csvInput === 'string' ? [csvInput] : csvInput;
  const maxRowsPerFile = options?.maxRowsPerFile ?? 500;
  if (!Number.isSafeInteger(maxRowsPerFile) || maxRowsPerFile <= 0) {
    throw new RangeError('maxRowsPerFile must be a positive safe integer');
  }

  const issues: ValidationIssue[] = [];
  const invoiceToChunk = new Map<string, number>();
  const invoiceHeaders = new Map<string, InvoiceHeaderSnapshot>();
  let totalRows = 0;

  if (chunks.length === 0) {
    addIssue(issues, 'error', 'XERO_EMPTY_CSV', 'No CSV input provided');
    return makeResult(issues, 0, { chunkCount: 0, uniqueInvoices: 0 });
  }

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunkText = chunks[chunkIndex] ?? '';
    const rows = safeParseCsv(chunkText, ',', issues, 'XERO', chunkIndex);
    if (rows === null) {
      continue;
    }
    if (rows.length === 0) {
      addIssue(issues, 'error', 'XERO_EMPTY_CSV', 'CSV chunk contains no header row', {
        chunkIndex,
      });
      continue;
    }

    const header = rows[0] ?? [];
    if (!arraysEqual(header, XERO_BILLS_HEADERS)) {
      addIssue(
        issues,
        'error',
        'XERO_INVALID_HEADERS',
        `Invalid Xero Bills header: ${describeHeaderDiff(header, XERO_BILLS_HEADERS)}`,
        { row: 1, chunkIndex }
      );
      continue;
    }

    const dataRows = rows.slice(1);
    totalRows += dataRows.length;

    if (dataRows.length > maxRowsPerFile) {
      addIssue(
        issues,
        'error',
        'XERO_CHUNK_ROW_LIMIT_EXCEEDED',
        `Chunk has ${dataRows.length} data rows, exceeding maxRowsPerFile (${maxRowsPerFile})`,
        { chunkIndex }
      );
    }

    for (let i = 0; i < dataRows.length; i++) {
      const rowNum = i + 2;
      const cols = dataRows[i] ?? [];
      if (cols.length !== XERO_BILLS_HEADERS.length) {
        addIssue(
          issues,
          'error',
          'XERO_COLUMN_COUNT_MISMATCH',
          `Expected ${XERO_BILLS_HEADERS.length} columns, got ${cols.length}`,
          { row: rowNum, chunkIndex }
        );
        continue;
      }

      for (let r = 0; r < XERO_REQUIRED_COLUMN_INDICES.length; r++) {
        const colIdx = XERO_REQUIRED_COLUMN_INDICES[r];
        if (colIdx === undefined) {
          continue;
        }
        const value = (cols[colIdx] ?? '').trim();
        if (value.length === 0) {
          addIssue(
            issues,
            'error',
            'XERO_MISSING_REQUIRED_FIELD',
            `Required column "${XERO_BILLS_HEADERS[colIdx]}" is empty`,
            { row: rowNum, column: XERO_BILLS_HEADERS[colIdx], chunkIndex }
          );
        }
      }

      const contactName = cols[0] ?? '';
      const invoiceNumber = cols[1] ?? '';
      const invoiceDate = cols[2] ?? '';
      const dueDate = cols[3] ?? '';
      const quantityRaw = cols[6] ?? '';
      const unitAmountRaw = cols[7] ?? '';
      const discountRaw = (cols[8] ?? '').trim();
      const taxAmountRaw = (cols[11] ?? '').trim();
      const currencyRaw = (cols[12] ?? '').trim();

      if (invoiceDate.length > 0 && classifyDate(invoiceDate) === 'invalid') {
        addIssue(
          issues,
          'error',
          'XERO_INVALID_DATE',
          `Invalid *InvoiceDate "${invoiceDate}"`,
          { row: rowNum, column: '*InvoiceDate', chunkIndex }
        );
      }
      if (dueDate.length > 0 && classifyDate(dueDate) === 'invalid') {
        addIssue(
          issues,
          'error',
          'XERO_INVALID_DATE',
          `Invalid *DueDate "${dueDate}"`,
          { row: rowNum, column: '*DueDate', chunkIndex }
        );
      }

      if (invoiceNumber.length > 0) {
        const existingChunk = invoiceToChunk.get(invoiceNumber);
        if (existingChunk === undefined) {
          invoiceToChunk.set(invoiceNumber, chunkIndex);
        } else if (existingChunk !== chunkIndex) {
          addIssue(
            issues,
            'error',
            'XERO_SPLIT_INVOICE_ACROSS_CHUNKS',
            `Invoice "${invoiceNumber}" appears in both chunk ${existingChunk} and chunk ${chunkIndex}`,
            { row: rowNum, column: '*InvoiceNumber', chunkIndex }
          );
        }

        const existingHeader = invoiceHeaders.get(invoiceNumber);
        if (existingHeader === undefined) {
          invoiceHeaders.set(invoiceNumber, {
            invoiceDate,
            dueDate,
            contactName,
            currency: currencyRaw,
          });
        } else if (
          existingHeader.invoiceDate !== invoiceDate ||
          existingHeader.dueDate !== dueDate ||
          existingHeader.contactName !== contactName ||
          existingHeader.currency !== currencyRaw
        ) {
          addIssue(
            issues,
            'error',
            'XERO_INCONSISTENT_INVOICE_HEADER',
            `Invoice "${invoiceNumber}" has inconsistent ContactName, InvoiceDate, DueDate, or Currency across rows`,
            { row: rowNum, column: '*InvoiceNumber', chunkIndex }
          );
        }
      }

      const qtyParsed = parseUnsignedDecimalScaled(quantityRaw);
      if (qtyParsed === null || qtyParsed.value <= 0n) {
        addIssue(
          issues,
          'error',
          'XERO_INVALID_QUANTITY',
          `Invalid *Quantity "${quantityRaw}" (expected positive plain decimal)`,
          { row: rowNum, column: '*Quantity', chunkIndex }
        );
      }

      const unitCents = parsePlainDecimalCents(unitAmountRaw, true);
      if (unitCents === null) {
        addIssue(
          issues,
          'error',
          'XERO_INVALID_UNIT_AMOUNT',
          `Invalid *UnitAmount "${unitAmountRaw}" (expected plain decimal with at most 2 decimals)`,
          { row: rowNum, column: '*UnitAmount', chunkIndex }
        );
      }

      if (qtyParsed !== null && qtyParsed.value > 0n && unitCents !== null) {
        const divisor = 10n ** BigInt(qtyParsed.scale);
        const remainder = (qtyParsed.value * unitCents) % divisor;
        if (remainder !== 0n) {
          addIssue(
            issues,
            'error',
            'XERO_SUBCENT_LINE_DRIFT',
            `Quantity ${quantityRaw} * UnitAmount ${unitAmountRaw} produces sub-cent drift`,
            { row: rowNum, column: '*UnitAmount', chunkIndex }
          );
        }
      }

      if (discountRaw.length > 0) {
        addIssue(
          issues,
          'warning',
          'XERO_DISCOUNT_DOUBLE_DEDUCTION_RISK',
          'Discount column is populated; when UnitAmount is already net of coupons, Xero will deduct the discount twice',
          { row: rowNum, column: 'Discount', chunkIndex }
        );
      }

      if (taxAmountRaw.length > 0 && parsePlainDecimalCents(taxAmountRaw, true) === null) {
        addIssue(
          issues,
          'error',
          'XERO_INVALID_TAX_AMOUNT',
          `Invalid TaxAmount "${taxAmountRaw}"`,
          { row: rowNum, column: 'TaxAmount', chunkIndex }
        );
      }

      if (currencyRaw.length > 0 && !/^[A-Z]{3}$/.test(currencyRaw)) {
        addIssue(
          issues,
          'error',
          'XERO_INVALID_CURRENCY',
          `Invalid Currency "${currencyRaw}" (expected 3-letter uppercase ISO code)`,
          { row: rowNum, column: 'Currency', chunkIndex }
        );
      }
    }
  }

  return makeResult(issues, totalRows, {
    chunkCount: chunks.length,
    totalRows,
    uniqueInvoices: invoiceToChunk.size,
  });
}

function isValidBelegdatum(raw: string): boolean {
  if (!/^\d{4}$/.test(raw)) {
    return false;
  }
  const day = Number(raw.slice(0, 2));
  const month = Number(raw.slice(2, 4));
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const maxByMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maxDay = maxByMonth[month - 1];
  return maxDay !== undefined && day <= maxDay;
}

/**
 * Validates a semicolon-delimited DATEV EXTF 700 Buchungsstapel v13 CSV file.
 */
export function validateDatevExtfCsv(csvText: string): ValidationResult {
  const issues: ValidationIssue[] = [];
  const rows = safeParseCsv(csvText, ';', issues, 'DATEV');
  if (rows === null) {
    return makeResult(issues, 0, { skr: 'unknown' });
  }
  if (rows.length < 2) {
    addIssue(
      issues,
      'error',
      'DATEV_MISSING_HEADERS',
      'DATEV EXTF CSV must include both the 31-field header row (line 1) and the 20-column header row (line 2)'
    );
    return makeResult(issues, 0, { skr: 'unknown' });
  }

  const extfRow = rows[0] ?? [];
  if (extfRow.length !== 31) {
    addIssue(
      issues,
      'error',
      'DATEV_INVALID_HEADER_FIELD_COUNT',
      `DATEV EXTF line 1 must have exactly 31 fields, got ${extfRow.length}`,
      { row: 1 }
    );
  }
  if (extfRow[0] !== 'EXTF') {
    addIssue(issues, 'error', 'DATEV_INVALID_FORMAT_TAG', `Field 1 must be "EXTF", got "${extfRow[0] ?? ''}"`, { row: 1 });
  }
  if (extfRow[1] !== '700') {
    addIssue(issues, 'error', 'DATEV_INVALID_VERSION', `Field 2 must be "700", got "${extfRow[1] ?? ''}"`, { row: 1 });
  }
  if (extfRow[2] !== '21') {
    addIssue(issues, 'error', 'DATEV_INVALID_CATEGORY', `Field 3 must be "21", got "${extfRow[2] ?? ''}"`, { row: 1 });
  }
  if (extfRow[3] !== 'Buchungsstapel') {
    addIssue(
      issues,
      'error',
      'DATEV_INVALID_FORMAT_NAME',
      `Field 4 must be "Buchungsstapel", got "${extfRow[3] ?? ''}"`,
      { row: 1 }
    );
  }
  if (extfRow[4] !== '13') {
    addIssue(
      issues,
      'error',
      'DATEV_INVALID_FORMAT_VERSION',
      `Field 5 must be "13", got "${extfRow[4] ?? ''}"`,
      { row: 1 }
    );
  }

  const skrRaw = extfRow[26] ?? '';
  if (skrRaw !== '03' && skrRaw !== '04') {
    addIssue(
      issues,
      'error',
      'DATEV_INVALID_SKR',
      `Field 27 (Sachkontenrahmen) must be "03" or "04", got "${skrRaw}"`,
      { row: 1 }
    );
  }

  const colHeader = rows[1] ?? [];
  if (!arraysEqual(colHeader, DATEV_EXTF_HEADERS)) {
    addIssue(
      issues,
      'error',
      'DATEV_INVALID_COLUMNS',
      `Line 2 columns do not match DATEV EXTF specification: ${describeHeaderDiff(colHeader, DATEV_EXTF_HEADERS)}`,
      { row: 2 }
    );
  }

  const dataRows = rows.slice(2);
  for (let i = 0; i < dataRows.length; i++) {
    const rowNum = i + 3;
    const cols = dataRows[i] ?? [];
    if (cols.length !== DATEV_EXTF_HEADERS.length) {
      addIssue(
        issues,
        'error',
        'DATEV_COLUMN_COUNT_MISMATCH',
        `Expected ${DATEV_EXTF_HEADERS.length} columns, got ${cols.length}`,
        { row: rowNum }
      );
      continue;
    }

    const amountRaw = cols[0] ?? '';
    if (!/^\d+,\d{2}$/.test(amountRaw) || /^0+,00$/.test(amountRaw)) {
      addIssue(
        issues,
        'error',
        'DATEV_INVALID_AMOUNT',
        `Invalid Umsatz "${amountRaw}" (expected positive unsigned comma-decimal, e.g. "842,10")`,
        { row: rowNum, column: DATEV_EXTF_HEADERS[0] }
      );
    }

    const sh = cols[1] ?? '';
    if (sh !== 'S' && sh !== 'H') {
      addIssue(
        issues,
        'error',
        'DATEV_INVALID_SH_INDICATOR',
        `Soll/Haben-Kz must be "S" or "H", got "${sh}"`,
        { row: rowNum, column: DATEV_EXTF_HEADERS[1] }
      );
    }

    const currency = cols[2] ?? '';
    if (!/^[A-Z]{3}$/.test(currency)) {
      addIssue(
        issues,
        'error',
        'DATEV_INVALID_CURRENCY',
        `WKZ Umsatz must be 3 uppercase ASCII letters, got "${currency}"`,
        { row: rowNum, column: DATEV_EXTF_HEADERS[2] }
      );
    }

    const konto = cols[6] ?? '';
    if (!/^\d+$/.test(konto)) {
      addIssue(
        issues,
        'error',
        'DATEV_INVALID_ACCOUNT',
        `Konto must be numeric, got "${konto}"`,
        { row: rowNum, column: DATEV_EXTF_HEADERS[6] }
      );
    }

    const gegenkonto = cols[7] ?? '';
    if (!/^\d+$/.test(gegenkonto)) {
      addIssue(
        issues,
        'error',
        'DATEV_INVALID_ACCOUNT',
        `Gegenkonto must be numeric, got "${gegenkonto}"`,
        { row: rowNum, column: DATEV_EXTF_HEADERS[7] }
      );
    }

    const belegdatum = cols[9] ?? '';
    if (!isValidBelegdatum(belegdatum)) {
      addIssue(
        issues,
        'error',
        'DATEV_INVALID_BELEGDATUM',
        `Belegdatum must be valid 4-digit DDMM, got "${belegdatum}"`,
        { row: rowNum, column: DATEV_EXTF_HEADERS[9] }
      );
    }

    const buchungstext = cols[13] ?? '';
    if (buchungstext.length > 60) {
      addIssue(
        issues,
        'error',
        'DATEV_BUCHUNGSTEXT_TOO_LONG',
        `Buchungstext length (${buchungstext.length}) exceeds 60 characters`,
        { row: rowNum, column: DATEV_EXTF_HEADERS[13] }
      );
    }
  }

  return makeResult(issues, dataRows.length, {
    skr: skrRaw === '03' || skrRaw === '04' ? `SKR${skrRaw}` : 'invalid',
  });
}

/**
 * Validates a 20-column itemized Schedule C reconciliation CSV for header shape,
 * per-row integer-cent invariants, SplitPart syntax, and optional per-document
 * bank charge totals.
 */
export function validateScheduleCCsv(
  csvText: string,
  options?: { expectedTotalCentsByDocument?: Readonly<Record<string, number>> }
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const rows = safeParseCsv(csvText, ',', issues, 'SCHEDULE_C');
  if (rows === null) {
    return makeResult(issues, 0, { uniqueDocuments: 0 });
  }
  if (rows.length === 0) {
    addIssue(issues, 'error', 'SCHEDULE_C_EMPTY_CSV', 'CSV input contains no header row');
    return makeResult(issues, 0, { uniqueDocuments: 0 });
  }

  const header = rows[0] ?? [];
  if (!arraysEqual(header, SCHEDULE_C_HEADERS)) {
    addIssue(
      issues,
      'error',
      'SCHEDULE_C_INVALID_HEADERS',
      `Invalid Schedule C headers: ${describeHeaderDiff(header, SCHEDULE_C_HEADERS)}`,
      { row: 1 }
    );
    return makeResult(issues, Math.max(0, rows.length - 1), { uniqueDocuments: 0 });
  }

  const dataRows = rows.slice(1);
  const docTotals = new Map<string, bigint>();

  for (let i = 0; i < dataRows.length; i++) {
    const rowNum = i + 2;
    const cols = dataRows[i] ?? [];
    if (cols.length !== SCHEDULE_C_HEADERS.length) {
      addIssue(
        issues,
        'error',
        'SCHEDULE_C_COLUMN_COUNT_MISMATCH',
        `Expected ${SCHEDULE_C_HEADERS.length} columns, got ${cols.length}`,
        { row: rowNum }
      );
      continue;
    }

    const docId = cols[7] ?? '';
    const splitPart = cols[8] ?? '';
    const splitMatch = /^([1-9]\d*)\/([1-9]\d*)$/.exec(splitPart);
    if (splitMatch === null) {
      addIssue(
        issues,
        'error',
        'SCHEDULE_C_INVALID_SPLIT_PART',
        `SplitPart must match "<part>/<total>" with positive integers, got "${splitPart}"`,
        { row: rowNum, column: 'SplitPart' }
      );
    } else {
      const part = Number(splitMatch[1]);
      const total = Number(splitMatch[2]);
      if (part > total) {
        addIssue(
          issues,
          'error',
          'SCHEDULE_C_INVALID_SPLIT_PART',
          `SplitPart "${splitPart}" has part index greater than split count`,
          { row: rowNum, column: 'SplitPart' }
        );
      }
    }

    const gross = parsePlainDecimalCents(cols[13] ?? '', true);
    const coupon = parsePlainDecimalCents(cols[14] ?? '', true);
    const net = parsePlainDecimalCents(cols[15] ?? '', true);
    const tax = parsePlainDecimalCents(cols[16] ?? '', true);
    const lineTotal = parsePlainDecimalCents(cols[17] ?? '', true);

    if (gross === null) {
      addIssue(issues, 'error', 'SCHEDULE_C_INVALID_AMOUNT', `Invalid ItemGross "${cols[13] ?? ''}"`, { row: rowNum, column: 'ItemGross' });
    }
    if (coupon === null) {
      addIssue(issues, 'error', 'SCHEDULE_C_INVALID_AMOUNT', `Invalid CouponDiscount "${cols[14] ?? ''}"`, { row: rowNum, column: 'CouponDiscount' });
    }
    if (net === null) {
      addIssue(issues, 'error', 'SCHEDULE_C_INVALID_AMOUNT', `Invalid ItemNet "${cols[15] ?? ''}"`, { row: rowNum, column: 'ItemNet' });
    }
    if (tax === null) {
      addIssue(issues, 'error', 'SCHEDULE_C_INVALID_AMOUNT', `Invalid AllocatedTax "${cols[16] ?? ''}"`, { row: rowNum, column: 'AllocatedTax' });
    }
    if (lineTotal === null) {
      addIssue(issues, 'error', 'SCHEDULE_C_INVALID_AMOUNT', `Invalid LineTotal "${cols[17] ?? ''}"`, { row: rowNum, column: 'LineTotal' });
    }

    if (gross !== null && coupon !== null && net !== null && net !== gross - coupon) {
      addIssue(
        issues,
        'error',
        'SCHEDULE_C_NET_MISMATCH',
        `ItemNet (${net.toString()}) does not equal ItemGross (${gross.toString()}) - CouponDiscount (${coupon.toString()})`,
        { row: rowNum, column: 'ItemNet' }
      );
    }
    if (net !== null && tax !== null && lineTotal !== null && lineTotal !== net + tax) {
      addIssue(
        issues,
        'error',
        'SCHEDULE_C_LINE_TOTAL_MISMATCH',
        `LineTotal (${lineTotal.toString()}) does not equal ItemNet (${net.toString()}) + AllocatedTax (${tax.toString()})`,
        { row: rowNum, column: 'LineTotal' }
      );
    }

    if (lineTotal !== null && docId.length > 0) {
      docTotals.set(docId, (docTotals.get(docId) ?? 0n) + lineTotal);
    }
  }

  if (options?.expectedTotalCentsByDocument !== undefined) {
    for (const [docId, rawExpected] of Object.entries(options.expectedTotalCentsByDocument)) {
      const expected = BigInt(assertSafeIntegerCents(rawExpected, `expectedTotalCentsByDocument[${docId}]`));
      const actual = docTotals.get(docId);
      if (actual === undefined || actual !== expected) {
        addIssue(
          issues,
          'error',
          'SCHEDULE_C_DOCUMENT_TOTAL_MISMATCH',
          `Document "${docId}" expected total ${expected.toString()} cents, got ${actual === undefined ? 'missing' : actual.toString()} cents`
        );
      }
    }
  }

  return makeResult(issues, dataRows.length, {
    uniqueDocuments: docTotals.size,
  });
}
