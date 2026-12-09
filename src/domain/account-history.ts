import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { bankAccounts, providerConnections, transactions } from '../db/schema.js';
import { decryptSecret } from '../lib/crypto.js';
import { getConfig } from '../lib/config.js';
import { badRequest, notFound } from '../lib/errors.js';
import { writeAuditLog } from '../lib/audit.js';
import { FintableClient, FintableHttpError } from '../providers/fintable/client.js';

/**
 * Storico di un conto su Fintable.
 *
 * Fintable fa partire ogni conto appena collegato da 30 giorni prima del collegamento (`sync_start_date`).
 * Anticipare quella data fa riscaricare lo storico mancante al sync giornaliero di Fintable, senza
 * ricollegare la banca e senza cambiare gli id dei conti. Qui si può solo anticipare: posticipare o
 * togliere la data accorcerebbe lo storico.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type FintableAccountHistory = {
  syncStartDate: string | null;
  lastTxDate: string | null;
  name: string | null;
};

function unwrap(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === 'object' && 'data' in payload) {
    const data = (payload as { data: unknown }).data;
    if (data && typeof data === 'object') return data as Record<string, unknown>;
  }
  return (payload ?? {}) as Record<string, unknown>;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

export async function readFintableAccountHistory(
  client: FintableClient,
  externalAccountId: string,
): Promise<FintableAccountHistory> {
  const acc = unwrap(await client.get<unknown>(`/accounts/${encodeURIComponent(externalAccountId)}`));
  return {
    syncStartDate: str(acc.sync_start_date),
    lastTxDate: str(acc.last_tx_date),
    name: str(acc.display_name) ?? str(acc.name),
  };
}

export type ExtendResult = {
  previous: string | null;
  requested: string;
  applied: string | null;
  /** Data più vecchia concessa dal provider, quando Fintable ha rifiutato quella chiesta. */
  earliestAllowed: string | null;
  reason: string | null;
};

/**
 * Anticipa `sync_start_date`. Se Fintable risponde 422 con `earliest_sync_start_date` e `clamp` è vero,
 * riprova una volta con quella data (solo se è comunque prima di quella attuale).
 */
export async function extendFintableSyncStartDate(
  client: FintableClient,
  externalAccountId: string,
  requested: string,
  opts: { clamp?: boolean; today?: string } = {},
): Promise<ExtendResult> {
  if (!DATE.test(requested)) throw badRequest('sync_start_date deve essere AAAA-MM-GG');
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  if (requested > today) throw badRequest('sync_start_date nel futuro');

  const current = await readFintableAccountHistory(client, externalAccountId);
  const previous = current.syncStartDate;
  const base = { previous, requested, earliestAllowed: null as string | null, reason: null as string | null };
  if (previous && requested >= previous) {
    throw badRequest(`Si può solo anticipare: la data attuale è ${previous}`);
  }

  const path = `/accounts/${encodeURIComponent(externalAccountId)}`;
  const send = async (date: string) => {
    const res = unwrap(await client.patch<unknown>(path, {}, { sync_start_date: date }));
    return str(res.sync_start_date) ?? date;
  };

  try {
    return { ...base, applied: await send(requested) };
  } catch (err) {
    if (!(err instanceof FintableHttpError) || err.status !== 422) throw err;
    const body = (err.body ?? {}) as { error?: { earliest_sync_start_date?: unknown; reason?: unknown } };
    const earliest = str(body.error?.earliest_sync_start_date);
    const reason = str(body.error?.reason);
    if (!earliest) throw badRequest(`Fintable ha rifiutato la data: ${err.message}`);
    if (!opts.clamp || (previous && earliest >= previous)) {
      return { ...base, applied: null, earliestAllowed: earliest, reason };
    }
    return { ...base, applied: await send(earliest), earliestAllowed: earliest, reason };
  }
}

async function clientForAccount(db: Db, accountId: string) {
  const [row] = await db
    .select({
      accountId: bankAccounts.id,
      tenantId: bankAccounts.tenantId,
      externalAccountId: bankAccounts.externalAccountId,
      name: bankAccounts.name,
      workspaceId: providerConnections.workspaceId,
      encryptedCredentials: providerConnections.encryptedCredentials,
    })
    .from(bankAccounts)
    .innerJoin(providerConnections, eq(providerConnections.id, bankAccounts.providerConnectionId))
    .where(eq(bankAccounts.id, accountId));
  if (!row) throw notFound('Account not found');
  const cfg = getConfig();
  const token = decryptSecret(row.encryptedCredentials, cfg.ENCRYPTION_KEY) || cfg.FINTABLE_API_TOKEN;
  if (!token) throw badRequest('Nessun token Fintable per questa connessione');
  const client = new FintableClient({
    baseUrl: cfg.FINTABLE_BASE_URL,
    token,
    workspaceId: row.workspaceId,
    dryRun: false,
  });
  return { row, client };
}

async function firstSpendoTransaction(db: Db, accountId: string): Promise<string | null> {
  const [r] = await db
    .select({ first: sql<string | null>`min(${transactions.bookingDate})::text` })
    .from(transactions)
    .where(eq(transactions.bankAccountId, accountId));
  return r?.first ?? null;
}

function asBadRequest(err: unknown): never {
  if (err instanceof FintableHttpError) throw badRequest(`Fintable: ${err.message}`, { status: err.status });
  throw err;
}

export async function adminAccountHistory(db: Db, accountId: string) {
  const { row, client } = await clientForAccount(db, accountId);
  const fintable = await readFintableAccountHistory(client, row.externalAccountId).catch(asBadRequest);
  return {
    account_id: row.accountId,
    name: row.name,
    fintable_sync_start_date: fintable.syncStartDate,
    fintable_last_tx_date: fintable.lastTxDate,
    spendo_first_transaction_date: await firstSpendoTransaction(db, row.accountId),
  };
}

export async function adminExtendAccountHistory(
  db: Db,
  accountId: string,
  body: { sync_start_date: string; clamp?: boolean },
) {
  const { row, client } = await clientForAccount(db, accountId);
  const result = await extendFintableSyncStartDate(client, row.externalAccountId, body.sync_start_date, {
    clamp: body.clamp ?? true,
  }).catch(asBadRequest);
  await writeAuditLog(db, {
    tenantId: row.tenantId,
    action: 'admin.account.extend_history',
    resource: 'bank_account',
    resourceId: row.accountId,
    metadata: { ...result },
  });
  return {
    account_id: row.accountId,
    previous_sync_start_date: result.previous,
    requested_sync_start_date: result.requested,
    applied_sync_start_date: result.applied,
    earliest_allowed: result.earliestAllowed,
    reason: result.reason,
    note: result.applied
      ? 'Fintable riscarica lo storico al prossimo sync giornaliero; Spendo lo prende al sync successivo.'
      : 'Data non applicata: vedi earliest_allowed.',
  };
}
