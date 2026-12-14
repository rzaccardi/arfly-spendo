import { toDecimalString } from '../../lib/amounts.js';
import { formatPartyName } from '../../lib/party-name.js';
import type { BankAccount, BankBalance, BankTransaction, PendingSnapshot } from '../types.js';

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord {
  return typeof value === 'object' && value !== null ? (value as UnknownRecord) : {};
}

function asString(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  return String(value);
}

export function mapFintableAccount(raw: unknown): BankAccount {
  const r = asRecord(raw);
  const enabled = r.enabled === undefined ? true : Boolean(r.enabled);
  return {
    externalId: asString(r.id),
    name: asString(r.display_name || r.name || r.id),
    iban: asNullableString(r.iban),
    currency: asString(r.currency, 'EUR'),
    accountType: asNullableString(r.type),
    status: enabled ? 'active' : 'disabled',
    balance: r.balance != null ? toDecimalString(asString(r.balance)) : null,
    balanceAvailable:
      r.balance_available != null ? toDecimalString(asString(r.balance_available)) : null,
    lastProviderUpdateAt: asNullableString(r.updated_at),
  };
}

export function balancesFromAccount(account: BankAccount): BankBalance[] {
  const asOf = account.lastProviderUpdateAt ?? new Date().toISOString();
  const out: BankBalance[] = [];
  if (account.balance != null) {
    out.push({
      balanceType: 'booked',
      amount: account.balance,
      currency: account.currency,
      asOf,
    });
  }
  if (account.balanceAvailable != null) {
    out.push({
      balanceType: 'available',
      amount: account.balanceAvailable,
      currency: account.currency,
      asOf,
    });
  }
  return out;
}

/**
 * Bank details read from the provider payload that Fintable returns under `raw` with
 * `?include=raw` (GoCardless / Berlin Group shape: `creditorAccount.iban`, `debtorName`,
 * `remittanceInformationUnstructured`, `endToEndId`, `mandateId`, ...; Plaid shape as fallback).
 * Every field is `null` when the bank does not send it.
 */
export type TransactionBankDetails = {
  direction: 'debit' | 'credit';
  counterparty_name: string | null;
  /** Where counterparty_name comes from: the bank's structured field or the remittance text */
  counterparty_name_source: 'structured' | 'remittance' | null;
  counterparty_iban: string | null;
  counterparty_bic: string | null;
  /** Our own side as the bank reports it (debtor on money out, creditor on money in) */
  own_name: string | null;
  own_iban: string | null;
  ultimate_counterparty_name: string | null;
  remittance_information: string | null;
  remittance_information_structured: string | null;
  end_to_end_id: string | null;
  mandate_id: string | null;
  creditor_id: string | null;
  bank_transaction_code: string | null;
  proprietary_bank_transaction_code: string | null;
  purpose_code: string | null;
  merchant_category_code: string | null;
  provider_transaction_id: string | null;
  entry_reference: string | null;
  additional_information: string | null;
  /** Payment purpose ("PER ...") extracted from an Italian bank transfer remittance text */
  remittance_purpose: string | null;
  /** TRN of an Italian bank transfer, extracted from the remittance text */
  transaction_reference: string | null;
  /** Invoice numbers named in the remittance text ("Factura 183", "SALDO FATTURA 154 E ACCONTO FATTURA 170") */
  invoice_references: string[];
  value_date: string | null;
};

export type ParsedRemittance = {
  counterpartyName: string;
  purpose: string | null;
  trn: string | null;
};

/**
 * Italian bank-transfer remittance text (UniCredit and others on CBI), where the bank sends no
 * structured counterparty. Fields are separated by two or more spaces:
 *   out: "DISPOSIZIONE DI BONIFICO … ALLE 15.34.32 A  <NAME> PER  <PURPOSE> TRN  <TRN> COMM …"
 *   in:  "BONIFICO A VOSTRO FAVORE … ALLE 14.59.28 DA  <NAME> PER  <PURPOSE> TRN  <TRN> COMM …"
 * Only the keyword matching the direction is accepted (A for money out, DA for money in).
 */
const INVOICE_KEYWORD =
  '(?:FATTUR[AE]|FATT\\.?|FT\\.?|FACTURAS?|FRA\\.?|FACT\\.?|INVOICES?|INV\\.?|RECHNUNG|FACTURES?)';
const INVOICE_NUMBER_PREFIX = '(?:\\s*(?:N(?:R|UM|O)?\\.?|N°|Nº|#)\\s*)?';
// A reference has at least one digit and may carry a short series or year: 154, 2026/0412, FV-123, A/45
const INVOICE_REF = '([A-Z]{0,4}[-/]?\\d[A-Z0-9]*(?:[-/.][A-Z0-9]+)*)';
const INVOICE_RE = new RegExp(
  `\\b${INVOICE_KEYWORD}${INVOICE_NUMBER_PREFIX}\\s*${INVOICE_REF}((?:\\s*(?:,|;|\\+|&|\\bE\\b|\\bY\\b|\\bAND\\b)\\s*${INVOICE_NUMBER_PREFIX}[A-Z]{0,4}[-/]?\\d[A-Z0-9]*(?:[-/.][A-Z0-9]+)*)*)`,
  'gi',
);
const INVOICE_REF_ONLY = new RegExp(`${INVOICE_NUMBER_PREFIX}${INVOICE_REF}`, 'gi');

/**
 * Invoice numbers named in a remittance text, in order, without repeats: "Factura 183" → ["183"],
 * "SALDO FATTURA 154 E ACCONTO FATTURA 170" → ["154", "170"], "FATTURE 12, 13 E 14" → ["12","13","14"].
 * Only numbers right after an invoice keyword count, so dates, TRN and amounts are not picked up.
 */
export function extractInvoiceReferences(text: string | null): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const m of text.matchAll(INVOICE_RE)) {
    const refs = [m[1]!, ...[...(m[2] ?? '').matchAll(INVOICE_REF_ONLY)].map((x) => x[1]!)];
    for (const raw of refs) {
      const ref = raw.replace(/[.\-/]+$/, '').toUpperCase();
      if (ref && !out.includes(ref)) out.push(ref);
    }
  }
  return out;
}

export function parseItalianTransferRemittance(
  text: string | null,
  direction: 'debit' | 'credit',
): ParsedRemittance | null {
  if (!text) return null;
  const keyword = direction === 'debit' ? 'A' : 'DA';
  const re = new RegExp(
    `(?:^|\\s)${keyword}\\s{2,}(.+?)\\s+PER\\s{2,}(.*?)(?:\\s+TRN\\s{2,}([A-Z0-9]+)|\\s{2,}COMM\\b|$)`,
  );
  const m = re.exec(text);
  if (!m) return null;
  const counterpartyName = m[1]!.replace(/\s+/g, ' ').trim();
  if (!counterpartyName) return null;
  const purpose = m[2]!.replace(/\s+/g, ' ').trim() || null;
  return { counterpartyName, purpose, trn: m[3] ?? null };
}

/** Values banks put in reference fields when there is no reference. */
// `CORE` / `B2B` are the SEPA scheme names, which some banks (CaixaBank) put in endToEndId.
const PLACEHOLDER_REFERENCES = new Set([
  'NOTPROVIDED',
  'NOT PROVIDED',
  'NONREF',
  'NONE',
  'N/A',
  'CORE',
  'B2B',
]);

/**
 * Normalise bank text before it is stored: Unicode NFC, no control characters, non-breaking and
 * other odd spaces turned into plain spaces, runs of whitespace (banks pad fixed-width fields)
 * collapsed to one space, trimmed.
 */
export function normalizeText(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\s\u00A0\u2007\u202F\u200B\uFEFF]+/g, ' ')
    .trim();
}

function cleanString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return null;
  const s = normalizeText(String(value));
  return s === '' ? null : s;
}

/** Comparable form of a party name: letters and digits only, upper case. */
function nameKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

/** Fintable joins description pieces (statement, counterparty, ...) with " -- ". */
const DESCRIPTION_SEPARATOR = ' -- ';

/**
 * Clean a Fintable composed text (`description`, `merchant`): normalise whitespace, split on
 * "--", trim stray dashes/commas around each piece, drop empty and repeated pieces and the
 * pieces that are just our own account holder's name (`ownName`), then join again with " -- ".
 * Returns null when nothing is left.
 */
export function cleanComposedText(
  value: unknown,
  ownName: string | null = null,
  /** Pieces to re-case as party names: 'all' (merchant) or the keys of known names (description) */
  names: 'all' | Set<string> = new Set(),
): string | null {
  const text = cleanString(value);
  if (!text) return null;
  const ownKey = ownName ? nameKey(ownName) : null;
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const piece of text.split(/\s*--\s*/)) {
    const part = piece.replace(/^[\s,;:\-–—]+|[\s,;:\-–—]+$/g, '').trim();
    if (!part) continue;
    const key = nameKey(part);
    if (!key) continue;
    if (ownKey && key === ownKey) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(names === 'all' || names.has(key) ? (formatPartyName(part) ?? part) : part);
  }
  return parts.length ? parts.join(DESCRIPTION_SEPARATOR) : null;
}

function cleanReference(value: unknown): string | null {
  const s = cleanString(value);
  if (!s) return null;
  return PLACEHOLDER_REFERENCES.has(s.toUpperCase()) ? null : s;
}

/** Like joinLines, but keeps the inner spacing of each line as the bank sent it. */
function rawLines(value: unknown): string | null {
  const lines = (Array.isArray(value) ? value : [value])
    .filter((x) => x !== null && x !== undefined && typeof x !== 'object')
    .map((x) => String(x).trim())
    .filter((x) => x !== '');
  return lines.length ? lines.join('  ') : null;
}

function joinLines(value: unknown): string | null {
  if (Array.isArray(value)) {
    const parts = value.map(cleanString).filter((x): x is string => x !== null);
    return parts.length ? parts.join(' ') : null;
  }
  return cleanString(value);
}

function normalizeIban(value: unknown): string | null {
  const s = cleanString(value);
  if (!s) return null;
  return s.replace(/\s+/g, '').toUpperCase();
}

function first<T>(...values: Array<T | null | undefined>): T | null {
  for (const v of values) if (v !== null && v !== undefined) return v;
  return null;
}

/** Account identifier of a Berlin Group `creditorAccount` / `debtorAccount` object. */
function accountIdentifier(account: UnknownRecord): string | null {
  return first(
    normalizeIban(account.iban),
    normalizeIban(account.bban),
    cleanString(account.maskedPan),
    cleanString(account.pan),
    cleanString(account.msisdn),
  );
}

/** The provider payload: `raw` of a Fintable transaction, or the record itself if already raw. */
export function providerPayload(fintableTx: unknown): UnknownRecord {
  const r = asRecord(fintableTx);
  const raw = asRecord(r.raw);
  return Object.keys(raw).length > 0 ? raw : r;
}

/**
 * Extract structured bank details. `amount` decides the side: money out (negative) → the
 * counterparty is the creditor (beneficiary); money in (positive) → the debtor (payer).
 * The other side is our own account, so it is never used as the counterparty.
 */
/** A field in either naming of the payload: GoCardless camelCase or Enable Banking snake_case. */
function pick(p: UnknownRecord, camel: string, snake: string): unknown {
  return p[camel] ?? p[snake];
}

/** Name of a party: a plain string (`creditorName`) or an object (`creditor: { name }`). */
function partyName(p: UnknownRecord, side: 'creditor' | 'debtor'): string | null {
  const party = p[side];
  return first(
    cleanString(p[`${side}Name`]),
    typeof party === 'object' && party !== null ? cleanString(asRecord(party).name) : cleanString(party),
  );
}

function agentBic(agent: unknown): string | null {
  if (typeof agent === 'object' && agent !== null) {
    const a = asRecord(agent);
    return first(cleanString(a.bic), cleanString(a.bic_fi), cleanString(a.bicFi));
  }
  return cleanString(agent);
}

function bankTransactionCode(code: unknown): string | null {
  if (typeof code === 'object' && code !== null) {
    const c = asRecord(code);
    const iso =
      [c.domain, c.family, c.subFamily ?? c.sub_family].map(cleanString).filter(Boolean).join('-') || null;
    const enableBanking = [c.code, c.sub_code].map(cleanString).filter(Boolean).join('-') || null;
    return first(iso, enableBanking, cleanString(c.description));
  }
  return cleanString(code);
}

/**
 * Extract structured bank details. The side comes from the bank's credit/debit indicator when
 * present, otherwise from the sign of `amount`: money out → the counterparty is the creditor
 * (beneficiary); money in → the debtor (payer). The other side is our own account, so it is
 * never used as the counterparty.
 */
export function extractBankDetails(fintableTx: unknown, amount?: string | null): TransactionBankDetails {
  const tx = asRecord(fintableTx);
  const p = providerPayload(fintableTx);
  const indicator = cleanString(pick(p, 'creditDebitIndicator', 'credit_debit_indicator'))?.toUpperCase();
  const amt = Number(
    amount ??
      tx.amount ??
      asRecord(pick(p, 'transactionAmount', 'transaction_amount')).amount ??
      p.amount ??
      0,
  );
  const direction: 'debit' | 'credit' =
    indicator === 'DBIT' ? 'debit' : indicator === 'CRDT' ? 'credit' : amt < 0 ? 'debit' : 'credit';
  const out = direction === 'debit';

  const side = out ? 'creditor' : 'debtor';
  const account = asRecord(p[`${side}Account`] ?? p[`${side}_account`]);
  const agent = p[`${side}Agent`] ?? p[`${side}_agent`];
  const ownSide = out ? 'debtor' : 'creditor';
  const ownAccount = asRecord(p[`${ownSide}Account`] ?? p[`${ownSide}_account`]);

  // Plaid fallback: counterparties[] / payment_meta
  const plaidCounterparty = Array.isArray(p.counterparties) ? asRecord(p.counterparties[0]) : {};
  const paymentMeta = asRecord(p.payment_meta);

  const structured = p.remittanceInformationStructured;
  const valueDateTime = cleanString(p.valueDateTime);
  // The original text keeps the bank's double-space field separators, which the Italian
  // transfer parser relies on; what is stored and exposed is the normalised text.
  const remittanceOriginal = first(
    rawLines(p.remittanceInformationUnstructured),
    rawLines(p.remittanceInformationUnstructuredArray),
    rawLines(p.remittance_information),
  );
  const remittance = remittanceOriginal ? cleanString(remittanceOriginal) : null;
  const structuredName = first(
    partyName(p, side),
    cleanString(out ? paymentMeta.payee : paymentMeta.payer),
    cleanString(plaidCounterparty.name),
  );
  const parsed = parseItalianTransferRemittance(remittanceOriginal, direction);

  return {
    direction,
    counterparty_name: formatPartyName(structuredName ?? parsed?.counterpartyName ?? null),
    counterparty_name_source: structuredName ? 'structured' : parsed ? 'remittance' : null,
    counterparty_iban: accountIdentifier(account),
    counterparty_bic: agentBic(agent),
    own_name: formatPartyName(partyName(p, ownSide)),
    own_iban: accountIdentifier(ownAccount),
    ultimate_counterparty_name: formatPartyName(
      out
        ? cleanString(pick(p, 'ultimateCreditor', 'ultimate_creditor'))
        : cleanString(pick(p, 'ultimateDebtor', 'ultimate_debtor')),
    ),
    remittance_information: remittance,
    remittance_information_structured: first(
      joinLines(
        typeof structured === 'object' && structured !== null && !Array.isArray(structured)
          ? asRecord(structured).reference
          : structured,
      ),
      joinLines(p.remittanceInformationStructuredArray),
      cleanReference(p.reference_number),
    ),
    end_to_end_id: first(
      cleanReference(pick(p, 'endToEndId', 'end_to_end_id')),
      cleanReference(paymentMeta.reference_number),
    ),
    mandate_id: cleanReference(pick(p, 'mandateId', 'mandate_id')),
    creditor_id: cleanReference(pick(p, 'creditorId', 'creditor_id')),
    bank_transaction_code: first(
      bankTransactionCode(pick(p, 'bankTransactionCode', 'bank_transaction_code')),
      cleanString(p.transaction_code),
    ),
    proprietary_bank_transaction_code: cleanString(p.proprietaryBankTransactionCode),
    purpose_code: cleanString(pick(p, 'purposeCode', 'purpose_code')),
    merchant_category_code: cleanString(pick(p, 'merchantCategoryCode', 'merchant_category_code')),
    provider_transaction_id: first(
      cleanString(pick(p, 'transactionId', 'transaction_id')),
      cleanString(p.internalTransactionId),
    ),
    entry_reference: cleanReference(pick(p, 'entryReference', 'entry_reference')),
    additional_information: first(cleanString(p.additionalInformation), cleanString(p.note)),
    remittance_purpose: parsed?.purpose ?? null,
    transaction_reference: parsed?.trn ?? null,
    // the "PER …" part when the transfer was parsed, so the TRN and fees are never read as invoices
    invoice_references: extractInvoiceReferences(parsed ? parsed.purpose : remittance),
    value_date: first(
      cleanString(pick(p, 'valueDate', 'value_date')),
      valueDateTime ? valueDateTime.slice(0, 10) : null,
    ),
  };
}

/** Our own side's name in the bank payload: the debtor on money out, the creditor on money in. */
export function ownPartyName(fintableTx: unknown, direction: 'debit' | 'credit'): string | null {
  return partyName(providerPayload(fintableTx), direction === 'debit' ? 'debtor' : 'creditor');
}

export function mapFintableTransaction(raw: unknown): BankTransaction {
  const r = asRecord(raw);
  const amount = toDecimalString(asString(r.amount, '0'));
  const details = extractBankDetails(r, amount);
  const ownName = ownPartyName(r, details.direction);
  // Fintable's description and merchant also repeat our own name ("Factura 183 -- <us> -- <them>"):
  // drop it. If nothing would be left, keep the whitespace-cleaned original.
  const payload = providerPayload(r);
  const partyKeys = new Set(
    [partyName(payload, 'creditor'), partyName(payload, 'debtor'), details.counterparty_name]
      .filter((x): x is string => Boolean(x))
      .map(nameKey),
  );
  const description =
    cleanComposedText(r.description, ownName, partyKeys) ?? cleanString(r.description);

  return {
    externalId: asString(r.id),
    bookingDate: asString(r.date),
    valueDate: details.value_date ?? asNullableString(r.auth_date) ?? asNullableString(r.date),
    amount,
    currency: asString(r.currency, 'EUR'),
    description,
    counterpartyName:
      details.counterparty_name ??
      cleanComposedText(r.merchant, ownName, 'all') ??
      formatPartyName(cleanString(r.counterparty_name)),
    counterpartyIban: details.counterparty_iban ?? normalizeIban(r.counterparty_iban),
    status: 'booked',
    providerUpdatedAt: asNullableString(r.updated_at),
    // Whole Fintable object, including the provider payload under `raw` (?include=raw).
    raw: r,
  };
}

export function mapPendingSnapshot(payload: unknown): PendingSnapshot {
  const p = asRecord(payload);
  const itemsRaw = Array.isArray(p.data) ? p.data : [];
  return {
    supported: p.supported === undefined ? true : Boolean(p.supported),
    asOf: asNullableString(p.as_of),
    items: itemsRaw.map((item) => {
      const r = asRecord(item);
      const details = extractBankDetails(r);
      const ownName = ownPartyName(r, details.direction);
      return {
        bookingDate: asString(r.date),
        amount: toDecimalString(asString(r.amount, '0')),
        currency: asString(r.currency, 'EUR'),
        description: cleanComposedText(r.description, ownName) ?? cleanString(r.description),
        counterpartyName: details.counterparty_name ?? cleanComposedText(r.merchant, ownName, 'all'),
        raw: r,
      };
    }),
  };
}

export function unwrapListData(payload: unknown): unknown[] {
  const p = asRecord(payload);
  if (Array.isArray(p.data)) return p.data;
  if (Array.isArray(payload)) return payload as unknown[];
  return [];
}

export function unwrapObjectData(payload: unknown): unknown {
  const p = asRecord(payload);
  if ('data' in p) return p.data;
  return payload;
}

export function nextCursorFromPage(payload: unknown): string | null {
  const p = asRecord(payload);
  const cursor = p.next_cursor;
  if (cursor === null || cursor === undefined || cursor === '') return null;
  return String(cursor);
}
