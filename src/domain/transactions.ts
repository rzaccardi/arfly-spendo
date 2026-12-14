import { and, asc, desc, eq, gte, ilike, inArray, lte, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { bankAccounts, pendingTransactions, tenants, transactions } from '../db/schema.js';
import { badRequest, notFound } from '../lib/errors.js';
import { toDecimalString } from '../lib/amounts.js';
import { extractBankDetails } from '../providers/fintable/mapper.js';
import { formatPartyName } from '../lib/party-name.js';
import {
  clampLimit,
  decodeCursor,
  paginationResponse,
} from '../lib/pagination.js';

export type TransactionFilters = {
  tenantIds: string[];
  tenantId?: string;
  accountId?: string;
  dateFrom?: string;
  dateTo?: string;
  type?: 'credit' | 'debit';
  status?: string;
  minAmount?: string;
  maxAmount?: string;
  /** Free-text search on description / counterparty */
  q?: string;
  cursor?: string;
  limit?: number;
  includePending?: boolean;
  /** Add the stored provider payload as `raw` to every item */
  includeRaw?: boolean;
};

export async function listTransactions(db: Db, filters: TransactionFilters) {
  const tenantIds = filters.tenantId
    ? filters.tenantIds.filter((id) => id === filters.tenantId)
    : filters.tenantIds;
  if (tenantIds.length === 0) {
    return { data: [], pagination: { next_cursor: null, has_more: false } };
  }

  const limit = clampLimit(filters.limit, 50, 5000);
  const conditions = [inArray(transactions.tenantId, tenantIds)];

  if (filters.accountId) conditions.push(eq(transactions.bankAccountId, filters.accountId));
  if (filters.dateFrom) conditions.push(gte(transactions.bookingDate, filters.dateFrom));
  if (filters.dateTo) conditions.push(lte(transactions.bookingDate, filters.dateTo));
  if (filters.status) conditions.push(eq(transactions.status, filters.status));
  if (filters.type === 'credit') {
    conditions.push(sql`${transactions.amount}::numeric > 0`);
  } else if (filters.type === 'debit') {
    conditions.push(sql`${transactions.amount}::numeric < 0`);
  }
  if (filters.minAmount) {
    conditions.push(sql`${transactions.amount}::numeric >= ${filters.minAmount}::numeric`);
  }
  if (filters.maxAmount) {
    conditions.push(sql`${transactions.amount}::numeric <= ${filters.maxAmount}::numeric`);
  }
  if (filters.q?.trim()) {
    const pattern = `%${filters.q.trim()}%`;
    conditions.push(
      or(
        ilike(transactions.description, pattern),
        ilike(transactions.counterpartyName, pattern),
        ilike(transactions.counterpartyIban, pattern),
      )!,
    );
  }

  if (filters.cursor) {
    let cursor;
    try {
      cursor = decodeCursor(filters.cursor);
    } catch {
      throw badRequest('Invalid cursor');
    }
    conditions.push(
      sql`(${transactions.createdAt}, ${transactions.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`,
    );
  }

  const rows = await db
    .select()
    .from(transactions)
    .where(and(...conditions))
    .orderBy(desc(transactions.createdAt), desc(transactions.id))
    .limit(limit + 1);

  const page = paginationResponse(rows, limit);
  const owners = await loadAccountOwners(db, page.data);
  return {
    data: page.data.map((row) =>
      serializeTransaction(row, { includeRaw: filters.includeRaw, owner: owners.get(row.bankAccountId) }),
    ),
    pagination: page.pagination,
  };
}

export async function getTransaction(
  db: Db,
  txId: string,
  allowedTenantIds: string[],
  opts: { includeRaw?: boolean } = {},
) {
  const row = await db.query.transactions.findFirst({
    where: eq(transactions.id, txId),
  });
  if (!row || !allowedTenantIds.includes(row.tenantId)) {
    throw notFound('Transaction not found');
  }
  const owners = await loadAccountOwners(db, [row]);
  return serializeTransaction(row, { ...opts, owner: owners.get(row.bankAccountId) });
}

export async function listPendingForAccounts(db: Db, accountIds: string[], tenantIds: string[]) {
  if (accountIds.length === 0 || tenantIds.length === 0) return [];
  const rows = await db
    .select()
    .from(pendingTransactions)
    .where(
      and(
        inArray(pendingTransactions.bankAccountId, accountIds),
        inArray(pendingTransactions.tenantId, tenantIds),
      ),
    )
    .orderBy(asc(pendingTransactions.bookingDate));

  return rows
    .filter((r) => {
      const payload = r.snapshotPayload as { placeholder?: boolean } | null;
      return !payload?.placeholder;
    })
    .map((r) => ({
      id: r.id,
      tenant_id: r.tenantId,
      bank_account_id: r.bankAccountId,
      booking_date: r.bookingDate,
      amount: toDecimalString(r.amount),
      currency: r.currency,
      description: r.description,
      counterparty_name: r.counterpartyName,
      status: 'pending',
      as_of: r.asOf?.toISOString() ?? null,
    }));
}

/**
 * Structured bank details for `/v1`, read from the stored provider payload. Rows synced before
 * Fintable was called with `include=raw` have no payload: every field is then `null` except the
 * direction (until they are re-aligned, see `npm run realign:raw`).
 */
/** Our own side of every movement of an account: account IBAN and the tenant's legal name. */
export type AccountOwner = { name: string | null; iban: string | null };

async function loadAccountOwners(
  db: Db,
  rows: Pick<typeof transactions.$inferSelect, 'bankAccountId'>[],
): Promise<Map<string, AccountOwner>> {
  const ids = [...new Set(rows.map((r) => r.bankAccountId))];
  if (ids.length === 0) return new Map();
  const found = await db
    .select({ id: bankAccounts.id, iban: bankAccounts.iban, legalName: tenants.legalName })
    .from(bankAccounts)
    .innerJoin(tenants, eq(tenants.id, bankAccounts.tenantId))
    .where(inArray(bankAccounts.id, ids));
  return new Map(found.map((a) => [a.id, { name: a.legalName, iban: a.iban }]));
}

/**
 * Structured bank details for `/v1`. `payer_*` is who sends the money, `payee_*` who receives it:
 * one side is the counterparty (as stored, already cleaned), the other is us — the name the bank
 * reports for our side, else the tenant's legal name; the IBAN from the payload, else the account's.
 */
export function bankDetailsFromRow(
  row: Pick<typeof transactions.$inferSelect, 'rawData' | 'amount'> &
    Partial<Pick<typeof transactions.$inferSelect, 'counterpartyName' | 'counterpartyIban'>>,
  owner?: AccountOwner,
) {
  const {
    value_date: _valueDate,
    counterparty_name: parsedName,
    counterparty_iban: parsedIban,
    own_name: ownName,
    own_iban: ownIban,
    ...details
  } = extractBankDetails(row.rawData ?? {}, toDecimalString(row.amount));
  const them = {
    name: row.counterpartyName ?? parsedName ?? null,
    iban: row.counterpartyIban ?? parsedIban ?? null,
  };
  const us = {
    name: ownName ?? formatPartyName(owner?.name ?? null),
    iban: ownIban ?? owner?.iban ?? null,
  };
  const [payer, payee] = details.direction === 'debit' ? [us, them] : [them, us];
  return {
    ...details,
    payer_name: payer.name,
    payer_iban: payer.iban,
    payee_name: payee.name,
    payee_iban: payee.iban,
  };
}

function serializeTransaction(
  row: typeof transactions.$inferSelect,
  opts: { includeRaw?: boolean; owner?: AccountOwner } = {},
) {
  return {
    id: row.id,
    tenant_id: row.tenantId,
    bank_account_id: row.bankAccountId,
    external_transaction_id: row.externalTransactionId,
    booking_date: row.bookingDate,
    value_date: row.valueDate,
    amount: toDecimalString(row.amount),
    currency: row.currency,
    description: row.description,
    counterparty_name: row.counterpartyName,
    counterparty_iban: row.counterpartyIban,
    status: row.status,
    bank_details: bankDetailsFromRow(row, opts.owner),
    ...(opts.includeRaw ? { raw: row.rawData ?? null } : {}),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}
