#!/usr/bin/env node
import 'dotenv/config';
import { createDb } from '../db/client.js';
import { loadConfig } from '../lib/config.js';
import { realignTransactionsRaw } from '../domain/realign-raw.js';

function argValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(`Riallinea i movimenti già salvati rileggendoli da Fintable con include=raw.

Usage:
  npm run realign:raw -- [--tenant-id UUID] [--account-id UUID] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--apply]

Senza --apply è un dry-run: legge Fintable (solo GET) e il DB, non scrive nulla.
Con --apply aggiorna solo raw_data, counterparty_name, counterparty_iban, value_date, description
delle righe esistenti. Non inserisce né cancella righe, non tocca il cursore del sync,
non invia webhook.
`);
  process.exit(0);
}

const config = loadConfig();
const { db, sql } = createDb(config.DATABASE_URL);
try {
  const apply = args.includes('--apply');
  const reports = await realignTransactionsRaw(db, {
    apply,
    tenantId: argValue(args, '--tenant-id'),
    accountId: argValue(args, '--account-id'),
    dateFrom: argValue(args, '--from'),
    dateTo: argValue(args, '--to'),
    log: (line) => console.log(line),
  });
  const total = reports.reduce(
    (acc, r) => ({
      fetched: acc.fetched + r.fetched,
      changed: acc.changed + r.changed,
      iban: acc.iban + r.with_counterparty_iban,
      errors: acc.errors + (r.error ? 1 : 0),
    }),
    { fetched: 0, changed: 0, iban: 0, errors: 0 },
  );
  console.log(
    `${apply ? 'APPLY' : 'DRY-RUN'} totale: conti=${reports.length} movimenti=${total.fetched} ` +
      `da aggiornare=${total.changed} con IBAN controparte=${total.iban} errori=${total.errors}`,
  );
  if (total.errors > 0) process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
