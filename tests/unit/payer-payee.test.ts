import { describe, expect, it } from 'vitest';
import { bankDetailsFromRow } from '../../src/domain/transactions.js';

const OWN_IBAN = 'IT60X0542811101000000123456';
const OTHER_IBAN = 'ES9121000418450200051332';
const owner = { name: 'ACME COSTRUZIONI SRL', iban: OWN_IBAN };

describe('bank_details payer / payee', () => {
  it('money in, bank sends both names (CaixaBank shape): payer is them, payee is us', () => {
    const d = bankDetailsFromRow(
      {
        amount: '1200.00',
        counterpartyName: 'Cliente Beta S.L.',
        counterpartyIban: null,
        rawData: { raw: { debtorName: 'CLIENTE BETA SL', creditorName: 'ACME COSTRUZIONI SRL' } },
      },
      owner,
    );
    expect(d).toMatchObject({
      direction: 'credit',
      payer_name: 'Cliente Beta S.L.',
      payer_iban: null,
      payee_name: 'Acme Costruzioni S.r.l.',
      payee_iban: OWN_IBAN,
    });
  });

  it('money out, only our IBAN and the remittance text (UniCredit shape): our name from the tenant', () => {
    const d = bankDetailsFromRow(
      {
        amount: '-300.50',
        counterpartyName: 'Fornitore Alfa S.r.l.',
        counterpartyIban: null,
        rawData: {
          raw: {
            credit_debit_indicator: 'DBIT',
            debtor_account: { iban: OWN_IBAN },
            remittance_information: ['DISPOSIZIONE DI BONIFICO A  FORNITORE ALFA SRL PER  FATTURA 9 TRN  1191000000000009'],
          },
        },
      },
      { name: 'ACME COSTRUZIONI SRL', iban: null },
    );
    expect(d).toMatchObject({
      payer_name: 'Acme Costruzioni S.r.l.',
      payer_iban: OWN_IBAN,
      payee_name: 'Fornitore Alfa S.r.l.',
      payee_iban: null,
      transaction_reference: '1191000000000009',
    });
  });

  it('fees: no counterparty, only our side', () => {
    const d = bankDetailsFromRow({ amount: '-2.00', counterpartyName: null, rawData: {} }, owner);
    expect(d).toMatchObject({ payer_name: 'Acme Costruzioni S.r.l.', payee_name: null, payee_iban: null });
  });

  it('the counterparty IBAN is used when the bank sends it', () => {
    const d = bankDetailsFromRow(
      { amount: '-10', counterpartyName: 'X', counterpartyIban: OTHER_IBAN, rawData: {} },
      undefined,
    );
    expect(d).toMatchObject({ payer_name: null, payer_iban: null, payee_iban: OTHER_IBAN });
  });
});
