import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type postgres from 'postgres';
import type { Db } from '../../src/db/client.js';
import { bankAccounts, tenants, transactions } from '../../src/db/schema.js';
import { realignTransactionsRaw } from '../../src/domain/realign-raw.js';
import { FintableClient } from '../../src/providers/fintable/client.js';
import { createFintableProvider } from '../../src/providers/fintable/adapter.js';
import { buildTestApp, createTenantApp, createTestDb, seedAccountWithTx } from '../helpers.js';

const SUPPLIER_IBAN = 'ES9121000418450200051332';

const OWN_ACCOUNT_IBAN = 'IT60X0542811101000000123456';

describe('realign raw + /v1 bank_details', () => {
  let db: Db;
  let sql: ReturnType<typeof postgres>;
  let tenantId: string;
  let apiKey: string;
  let seeded: Awaited<ReturnType<typeof seedAccountWithTx>>;
  let app: Awaited<ReturnType<typeof buildTestApp>>;

  beforeAll(async () => {
    const ctx = await createTestDb();
    db = ctx.db;
    sql = ctx.sql;
    const t = await createTenantApp(db, {
      tenantName: `realign ${Date.now()}`,
      appName: `realign app ${Date.now()}`,
    });
    tenantId = t.tenant.id;
    apiKey = t.apiKey;
    seeded = await seedAccountWithTx(db, tenantId, { amount: '-25.50' });
    await db.update(tenants).set({ legalName: 'ACME COSTRUZIONI SRL' }).where(eq(tenants.id, tenantId));
    await db.update(bankAccounts).set({ iban: OWN_ACCOUNT_IBAN }).where(eq(bankAccounts.id, seeded.account.id));
    app = await buildTestApp(db);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await db.delete(tenants).where(eq(tenants.id, tenantId));
    await sql.end({ timeout: 5 });
  });

  function fixtureProvider() {
    const client = new FintableClient({
      baseUrl: 'https://fintable.io/api/v2',
      token: '',
      workspaceId: 'ws',
      dryRun: true,
    });
    return createFintableProvider(client, {
      transactionsByAccount: {
        [seeded.account.externalAccountId]: [
          {
            id: seeded.transaction.externalTransactionId,
            date: '2026-01-15',
            amount: '-25.50',
            currency: 'EUR',
            description: 'Coffee',
            merchant: 'Cafe',
            raw: {
              creditorName: 'CAFE ROMA SRL',
              creditorAccount: { iban: SUPPLIER_IBAN },
              remittanceInformationUnstructured: 'Fattura 42',
              endToEndId: 'E2E-42',
              valueDate: '2026-01-14',
            },
          },
          // not stored locally: must be ignored, never inserted
          { id: 'tx_not_stored', date: '2026-01-16', amount: '-1.00', currency: 'EUR' },
        ],
      },
    });
  }

  it('dry-run reports changes but writes nothing', async () => {
    const reports = await realignTransactionsRaw(db, {
      apply: false,
      tenantId,
      providerFor: fixtureProvider,
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      fetched: 2,
      matched: 1,
      not_stored: 1,
      changed: 1,
      with_raw: 1,
      with_counterparty_iban: 1,
    });
    const row = await db.query.transactions.findFirst({
      where: eq(transactions.id, seeded.transaction.id),
    });
    expect(row!.counterpartyIban).toBeNull();
  });

  it('apply updates only existing rows, then /v1 exposes the details', async () => {
    await realignTransactionsRaw(db, { apply: true, tenantId, providerFor: fixtureProvider });

    const rows = await db.query.transactions.findMany({
      where: eq(transactions.bankAccountId, seeded.account.id),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.counterpartyIban).toBe(SUPPLIER_IBAN);
    expect(rows[0]!.counterpartyName).toBe('Cafe Roma S.r.l.');
    expect(rows[0]!.valueDate).toBe('2026-01-14');

    const res = await app.inject({
      method: 'GET',
      url: `/v1/transactions?account_id=${seeded.account.id}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(res.statusCode).toBe(200);
    const item = res.json().data[0];
    expect(item.counterparty_iban).toBe(SUPPLIER_IBAN);
    expect(item.bank_details).toMatchObject({
      direction: 'debit',
      // money out: we pay (tenant legal name + account IBAN, the bank sent no debtor), they receive
      payer_name: 'Acme Costruzioni S.r.l.',
      payer_iban: OWN_ACCOUNT_IBAN,
      payee_name: 'Cafe Roma S.r.l.',
      payee_iban: SUPPLIER_IBAN,
      remittance_information: 'Fattura 42',
      end_to_end_id: 'E2E-42',
      mandate_id: null,
    });
    expect(item.raw).toBeUndefined();

    const one = await app.inject({
      method: 'GET',
      url: `/v1/transactions/${seeded.transaction.id}?include=raw`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(one.statusCode).toBe(200);
    expect(one.json().data.raw.raw.creditorName).toBe('CAFE ROMA SRL'); // raw stays as the bank sent it

    // a second run finds nothing left to change
    const again = await realignTransactionsRaw(db, {
      apply: false,
      tenantId,
      providerFor: fixtureProvider,
    });
    expect(again[0]!.changed).toBe(0);
  });
});
