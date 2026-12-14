import { toDecimalString } from '../../lib/amounts.js';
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
  counterparty_iban: string | null;
  counterparty_bic: string | null;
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
  value_date: string | null;
};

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

function cleanString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

function cleanReference(value: unknown): string | null {
  const s = cleanString(value);
  if (!s) return null;
  return PLACEHOLDER_REFERENCES.has(s.toUpperCase()) ? null : s;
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

  // Plaid fallback: counterparties[] / payment_meta
  const plaidCounterparty = Array.isArray(p.counterparties) ? asRecord(p.counterparties[0]) : {};
  const paymentMeta = asRecord(p.payment_meta);

  const structured = p.remittanceInformationStructured;
  const valueDateTime = cleanString(p.valueDateTime);

  return {
    direction,
    counterparty_name: first(
      partyName(p, side),
      cleanString(out ? paymentMeta.payee : paymentMeta.payer),
      cleanString(plaidCounterparty.name),
    ),
    counterparty_iban: accountIdentifier(account),
    counterparty_bic: agentBic(agent),
    ultimate_counterparty_name: out
      ? cleanString(pick(p, 'ultimateCreditor', 'ultimate_creditor'))
      : cleanString(pick(p, 'ultimateDebtor', 'ultimate_debtor')),
    remittance_information: first(
      joinLines(p.remittanceInformationUnstructured),
      joinLines(p.remittanceInformationUnstructuredArray),
      joinLines(p.remittance_information),
    ),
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
    value_date: first(
      cleanString(pick(p, 'valueDate', 'value_date')),
      valueDateTime ? valueDateTime.slice(0, 10) : null,
    ),
  };
}

export function mapFintableTransaction(raw: unknown): BankTransaction {
  const r = asRecord(raw);
  const amount = toDecimalString(asString(r.amount, '0'));
  const details = extractBankDetails(r, amount);

  return {
    externalId: asString(r.id),
    bookingDate: asString(r.date),
    valueDate: details.value_date ?? asNullableString(r.auth_date) ?? asNullableString(r.date),
    amount,
    currency: asString(r.currency, 'EUR'),
    description: asNullableString(r.description),
    counterpartyName:
      details.counterparty_name ??
      asNullableString(r.merchant) ??
      asNullableString(r.counterparty_name),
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
      return {
        bookingDate: asString(r.date),
        amount: toDecimalString(asString(r.amount, '0')),
        currency: asString(r.currency, 'EUR'),
        description: asNullableString(r.description),
        counterpartyName: details.counterparty_name ?? asNullableString(r.merchant),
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
