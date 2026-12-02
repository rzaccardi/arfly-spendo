import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, seedAccountWithTx } from '../helpers.js';
import { bankAccounts, tenants, transactions } from '../../src/db/schema.js';
import { pruneMissingAccounts } from '../../src/domain/sync.js';

describe('pruneMissingAccounts', async () => {
  const { db, sql } = await createTestDb();
  const [tenant] = await db
    .insert(tenants)
    .values({ name: `prune-${Date.now()}`, status: 'active' })
    .returning();

  afterAll(async () => {
    await db.delete(tenants).where(eq(tenants.id, tenant!.id));
    await sql.end();
  });

  it('deletes accounts Fintable no longer returns, with their transactions', async () => {
    const seeded = await seedAccountWithTx(db, tenant!.id);
    const kept = await db.query.bankAccounts.findFirst({
      where: eq(bankAccounts.id, seeded.account.id),
    });
    const [gone] = await db
      .insert(bankAccounts)
      .values({
        tenantId: tenant!.id,
        providerConnectionId: kept!.providerConnectionId,
        externalAccountId: 'acc_plaid_test',
        name: 'Plaid Checking (0000)',
        currency: 'USD',
        status: 'active',
      })
      .returning();
    await db.insert(transactions).values({
      tenantId: tenant!.id,
      bankAccountId: gone!.id,
      externalTransactionId: 'tx_plaid',
      bookingDate: '2026-10-20',
      amount: '-1.00',
      currency: 'USD',
      status: 'booked',
    });

    const conn = { id: kept!.providerConnectionId, tenantId: tenant!.id };

    // Empty provider list never prunes (guards against a provider glitch)
    expect((await pruneMissingAccounts(db, conn, [], 'job')).removed).toHaveLength(0);

    const res = await pruneMissingAccounts(db, conn, [kept!.externalAccountId], 'job');
    expect(res.removed.map((a) => a.externalAccountId)).toEqual(['acc_plaid_test']);

    const left = await db
      .select()
      .from(bankAccounts)
      .where(eq(bankAccounts.providerConnectionId, conn.id));
    expect(left.map((a) => a.id)).toEqual([kept!.id]);
    const orphanTx = await db
      .select()
      .from(transactions)
      .where(eq(transactions.bankAccountId, gone!.id));
    expect(orphanTx).toHaveLength(0);
  });
});
