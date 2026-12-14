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
const PLACEHOLDER_REFERENCES = new Set(['NOTPROVIDED', 'NOT PROVIDED', 'NONREF', 'NONE', 'N/A']);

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
export function extractBankDetails(fintableTx: unknown, amount?: string | null): TransactionBankDetails {
  const tx = asRecord(fintableTx);
  const p = providerPayload(fintableTx);
  const amt = Number(amount ?? tx.amount ?? asRecord(p.transactionAmount).amount ?? p.amount ?? 0);
  const direction: 'debit' | 'credit' = amt < 0 ? 'debit' : 'credit';
  const out = direction === 'debit';

  const side = out ? 'creditor' : 'debtor';
  const account = asRecord(p[`${side}Account`] ?? p[`${side}_account`]);
  const agent = p[`${side}Agent`];

  // Plaid fallback: counterparties[] / payment_meta
  const plaidCounterparty = Array.isArray(p.counterparties) ? asRecord(p.counterparties[0]) : {};
  const paymentMeta = asRecord(p.payment_meta);

  const bankCode = p.bankTransactionCode;
  const bankCodeStr =
    typeof bankCode === 'object' && bankCode !== null
      ? [asRecord(bankCode).domain, asRecord(bankCode).family, asRecord(bankCode).subFamily]
          .map(cleanString)
          .filter(Boolean)
          .join('-') || null
      : cleanString(bankCode);

  return {
    direction,
    counterparty_name: first(
      cleanString(p[`${side}Name`]),
      cleanString(out ? paymentMeta.payee : paymentMeta.payer),
      cleanString(plaidCounterparty.name),
    ),
    counterparty_iban: accountIdentifier(account),
    counterparty_bic: cleanString(typeof agent === 'object' ? asRecord(agent).bic : agent),
    ultimate_counterparty_name: cleanString(out ? p.ultimateCreditor : p.ultimateDebtor),
    remittance_information: first(
      joinLines(p.remittanceInformationUnstructured),
      joinLines(p.remittanceInformationUnstructuredArray),
    ),
    remittance_information_structured: first(
      joinLines(
        typeof p.remittanceInformationStructured === 'object' &&
          p.remittanceInformationStructured !== null &&
          !Array.isArray(p.remittanceInformationStructured)
          ? asRecord(p.remittanceInformationStructured).reference
          : p.remittanceInformationStructured,
      ),
      joinLines(p.remittanceInformationStructuredArray),
    ),
    end_to_end_id: first(cleanReference(p.endToEndId), cleanReference(paymentMeta.reference_number)),
    mandate_id: cleanReference(p.mandateId),
    creditor_id: cleanReference(p.creditorId),
    bank_transaction_code: first(bankCodeStr, cleanString(p.transaction_code)),
    proprietary_bank_transaction_code: cleanString(p.proprietaryBankTransactionCode),
    purpose_code: cleanString(p.purposeCode),
    merchant_category_code: cleanString(p.merchantCategoryCode),
    provider_transaction_id: first(cleanString(p.transactionId), cleanString(p.internalTransactionId)),
    entry_reference: cleanReference(p.entryReference),
    additional_information: cleanString(p.additionalInformation),
    value_date: first(cleanString(p.valueDate), cleanString(p.valueDateTime)?.slice(0, 10) ?? null),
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
