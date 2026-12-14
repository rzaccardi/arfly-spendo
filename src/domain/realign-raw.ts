import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { bankAccounts, providerConnections, tenants, transactions } from '../db/schema.js';
import { decryptSecret } from '../lib/crypto.js';
import { getConfig } from '../lib/config.js';
import { withExponentialBackoff } from '../lib/retry.js';
import type { BankingProvider } from '../providers/types.js';
import { createProviderForConnection } from './sync.js';

/**
 * Re-reads already stored transactions from Fintable with `include=raw` and refreshes, on rows
 * that already exist, only the fields derived from the provider payload: `raw_data`,
 * `counterparty_name`, `counterparty_iban`, `value_date` and the cleaned `description`. It never inserts or deletes rows,
 * never moves the incremental sync cursor and emits no webhooks.
 *
 * Dry-run unless `apply: true`.
 */
/** JSON with sorted keys: Postgres jsonb does not keep key order. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export type RealignOptions = {
  apply: boolean;
  tenantId?: string;
  accountId?: string;
  /** YYYY-MM-DD; default: all history Fintable has */
  dateFrom?: string;
  dateTo?: string;
  /** Test hook */
  providerFor?: (workspaceId: string, token: string) => BankingProvider;
  log?: (line: string) => void;
};

export type RealignAccountReport = {
  tenant: string;
  account_id: string;
  account_name: string;
  fetched: number;
  matched: number;
  not_stored: number;
  changed: number;
  with_raw: number;
  with_counterparty_iban: number;
  with_counterparty_name: number;
  error?: string;
};

export async function realignTransactionsRaw(
  db: Db,
  opts: RealignOptions,
): Promise<RealignAccountReport[]> {
  const log = opts.log ?? (() => undefined);
  const conditions = [eq(bankAccounts.status, 'active')];
  if (opts.tenantId) conditions.push(eq(bankAccounts.tenantId, opts.tenantId));
  if (opts.accountId) conditions.push(eq(bankAccounts.id, opts.accountId));

  const accounts = await db
    .select({
      id: bankAccounts.id,
      name: bankAccounts.name,
      externalAccountId: bankAccounts.externalAccountId,
      tenantId: bankAccounts.tenantId,
      tenantName: tenants.name,
      connectionId: providerConnections.id,
      workspaceId: providerConnections.workspaceId,
      encryptedCredentials: providerConnections.encryptedCredentials,
    })
    .from(bankAccounts)
    .innerJoin(providerConnections, eq(providerConnections.id, bankAccounts.providerConnectionId))
    .innerJoin(tenants, eq(tenants.id, bankAccounts.tenantId))
    .where(and(...conditions));

  const cfg = getConfig();
  const providers = new Map<string, BankingProvider>();
  const reports: RealignAccountReport[] = [];

  for (const acc of accounts) {
    const report: RealignAccountReport = {
      tenant: acc.tenantName,
      account_id: acc.id,
      account_name: acc.name,
      fetched: 0,
      matched: 0,
      not_stored: 0,
      changed: 0,
      with_raw: 0,
      with_counterparty_iban: 0,
      with_counterparty_name: 0,
    };
    reports.push(report);

    try {
      let provider = providers.get(acc.connectionId);
      if (!provider) {
        const token = decryptSecret(acc.encryptedCredentials, cfg.ENCRYPTION_KEY);
        provider = (opts.providerFor ?? createProviderForConnection)(acc.workspaceId, token);
        providers.set(acc.connectionId, provider);
      }

      let cursor: string | null = null;
      do {
        const page = await withExponentialBackoff(() =>
          provider!.getTransactions(acc.externalAccountId, {
            dateFrom: opts.dateFrom ?? null,
            dateTo: opts.dateTo ?? null,
            order: 'date',
            cursor,
            limit: 200,
          }),
        );
        for (const tx of page.data) {
          report.fetched += 1;
          const hasRaw =
            typeof tx.raw.raw === 'object' && tx.raw.raw !== null && Object.keys(tx.raw.raw).length > 0;
          if (hasRaw) report.with_raw += 1;
          if (tx.counterpartyIban) report.with_counterparty_iban += 1;
          if (tx.counterpartyName) report.with_counterparty_name += 1;

          const existing = await db.query.transactions.findFirst({
            where: and(
              eq(transactions.bankAccountId, acc.id),
              eq(transactions.externalTransactionId, tx.externalId),
            ),
          });
          if (!existing) {
            // Not stored yet: the normal sync will insert it.
            report.not_stored += 1;
            continue;
          }
          report.matched += 1;

          const changed =
            existing.counterpartyIban !== tx.counterpartyIban ||
            existing.counterpartyName !== tx.counterpartyName ||
            existing.valueDate !== tx.valueDate ||
            existing.description !== tx.description ||
            stableJson(existing.rawData ?? null) !== stableJson(tx.raw);
          if (!changed) continue;
          report.changed += 1;

          if (opts.apply) {
            await db
              .update(transactions)
              .set({
                rawData: tx.raw,
                counterpartyName: tx.counterpartyName,
                counterpartyIban: tx.counterpartyIban,
                valueDate: tx.valueDate,
                description: tx.description,
                updatedAt: new Date(),
              })
              .where(eq(transactions.id, existing.id));
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
    } catch (err) {
      report.error = err instanceof Error ? err.message : String(err);
    }

    log(
      `${opts.apply ? 'APPLY' : 'DRY-RUN'} ${report.tenant} / ${report.account_name}: ` +
        `fetched=${report.fetched} matched=${report.matched} changed=${report.changed} ` +
        `raw=${report.with_raw} iban=${report.with_counterparty_iban} name=${report.with_counterparty_name}` +
        (report.error ? ` ERROR=${report.error}` : ''),
    );
  }

  return reports;
}
