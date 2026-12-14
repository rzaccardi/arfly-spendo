import { describe, expect, it } from 'vitest';
import {
  extractBankDetails,
  mapFintableTransaction,
  mapPendingSnapshot,
} from '../../src/providers/fintable/mapper.js';

// Example IBANs are the public test IBANs used in banking documentation, not real accounts.
const OWN_IBAN = 'IT60X0542811101000000123456';
const SUPPLIER_IBAN = 'ES9121000418450200051332';
const CUSTOMER_IBAN = 'DE89370400440532013000';

/** Outgoing SEPA transfer, GoCardless / Berlin Group shape under `raw`. */
const outgoing = {
  id: 'tx_out',
  account_id: 'acc_1',
  date: '2026-12-11',
  amount: '-6439.62',
  currency: 'EUR',
  description: 'Factura 183 JJ SERVICIOS',
  merchant: null,
  updated_at: '2026-12-11T10:00:00Z',
  raw: {
    transactionId: 'bank-tx-1',
    internalTransactionId: 'int-1',
    entryReference: 'NOTPROVIDED',
    bookingDate: '2026-12-11',
    valueDate: '2026-12-10',
    transactionAmount: { amount: '-6439.62', currency: 'EUR' },
    creditorName: 'JJ SERVICIOS INTEGRALES SL',
    creditorAccount: { iban: 'ES91 2100 0418 4502 0005 1332' },
    creditorAgent: 'CAIXESBBXXX',
    debtorName: 'TESTI COSTRUZIONI SRL',
    debtorAccount: { iban: OWN_IBAN },
    remittanceInformationUnstructured: 'Factura 183',
    remittanceInformationUnstructuredArray: ['Factura 183', 'Obra Madrid'],
    endToEndId: 'E2E-183-2026',
    bankTransactionCode: 'PMNT-ICDT-ESCT',
    proprietaryBankTransactionCode: 'TRF',
    purposeCode: 'SUPP',
    ultimateCreditor: 'JJ SERVICIOS',
  },
};

/** Incoming transfer: the payer is the debtor, the creditor is our own account. */
const incoming = {
  id: 'tx_in',
  date: '2026-12-11',
  amount: '30000.50',
  currency: 'EUR',
  description: 'BONIFICO ISTANTANEO',
  merchant: 'Cliente Beta',
  raw: {
    debtorName: 'CLIENTE BETA SRL',
    debtorAccount: { iban: CUSTOMER_IBAN },
    debtorAgent: { bic: 'COBADEFFXXX' },
    creditorName: 'TESTI COSTRUZIONI SRL',
    creditorAccount: { iban: OWN_IBAN },
    remittanceInformationUnstructured: 'SAL 3 cantiere Roma',
    endToEndId: 'NOTPROVIDED',
  },
};

/** SEPA direct debit with mandate. */
const directDebit = {
  id: 'tx_sdd',
  date: '2026-12-05',
  amount: '-120.00',
  currency: 'EUR',
  description: 'ADDEBITO SDD',
  raw: {
    creditorName: 'ENEL ENERGIA SPA',
    creditorId: 'IT11ZZZ0000000000000',
    mandateId: 'MND-0001',
    creditorAccount: { iban: SUPPLIER_IBAN },
  },
};

describe('Fintable mapper — provider raw payload', () => {
  it('outgoing payment: counterparty is the creditor (beneficiary)', () => {
    const tx = mapFintableTransaction(outgoing);
    expect(tx.counterpartyIban).toBe(SUPPLIER_IBAN);
    expect(tx.counterpartyName).toBe('JJ SERVICIOS INTEGRALES SL');
    expect(tx.valueDate).toBe('2026-12-10');
    expect(tx.amount).toBe('-6439.62');
    // the whole Fintable object is kept, provider payload included
    expect(tx.raw).toEqual(outgoing);

    const d = extractBankDetails(outgoing);
    expect(d).toMatchObject({
      direction: 'debit',
      counterparty_bic: 'CAIXESBBXXX',
      ultimate_counterparty_name: 'JJ SERVICIOS',
      remittance_information: 'Factura 183',
      end_to_end_id: 'E2E-183-2026',
      bank_transaction_code: 'PMNT-ICDT-ESCT',
      proprietary_bank_transaction_code: 'TRF',
      purpose_code: 'SUPP',
      provider_transaction_id: 'bank-tx-1',
      entry_reference: null, // NOTPROVIDED placeholder dropped
      mandate_id: null,
    });
  });

  it('incoming payment: counterparty is the debtor (payer), never our own IBAN', () => {
    const tx = mapFintableTransaction(incoming);
    expect(tx.counterpartyIban).toBe(CUSTOMER_IBAN);
    expect(tx.counterpartyIban).not.toBe(OWN_IBAN);
    // structured name wins over Fintable's merchant
    expect(tx.counterpartyName).toBe('CLIENTE BETA SRL');

    const d = extractBankDetails(incoming);
    expect(d.direction).toBe('credit');
    expect(d.counterparty_bic).toBe('COBADEFFXXX');
    expect(d.remittance_information).toBe('SAL 3 cantiere Roma');
    expect(d.end_to_end_id).toBeNull();
  });

  it('direct debit exposes mandate and creditor id', () => {
    const d = extractBankDetails(directDebit);
    expect(d.mandate_id).toBe('MND-0001');
    expect(d.creditor_id).toBe('IT11ZZZ0000000000000');
    expect(mapFintableTransaction(directDebit).counterpartyIban).toBe(SUPPLIER_IBAN);
  });

  it('only the opposite side present: does not use it (it is our own account)', () => {
    const tx = mapFintableTransaction({
      id: 'tx_x',
      date: '2026-12-01',
      amount: '500',
      raw: { creditorAccount: { iban: OWN_IBAN }, creditorName: 'TESTI COSTRUZIONI SRL' },
    });
    expect(tx.counterpartyIban).toBeNull();
    expect(tx.counterpartyName).toBeNull();
  });

  it('raw absent: falls back to Fintable fields as before', () => {
    const tx = mapFintableTransaction({
      id: 'tx_plain',
      date: '2026-12-11',
      auth_date: '2026-12-10',
      amount: '-21553.00',
      currency: 'EUR',
      description: 'PAGAMENTO DELEGHE F23/F24',
      merchant: 'Agenzia Entrate',
      counterparty_iban: 'it60 x054 2811 1010 0000 0123 456',
    });
    expect(tx.counterpartyName).toBe('Agenzia Entrate');
    expect(tx.counterpartyIban).toBe(OWN_IBAN);
    expect(tx.valueDate).toBe('2026-12-10');
    expect(tx.description).toBe('PAGAMENTO DELEGHE F23/F24');

    const d = extractBankDetails({ id: 'tx_plain', amount: '-1', description: 'x' });
    expect(d.direction).toBe('debit');
    expect(d.remittance_information).toBeNull();
    expect(d.end_to_end_id).toBeNull();
  });

  it('nothing at all: everything null, no crash', () => {
    const tx = mapFintableTransaction({ id: 'tx_empty', date: '2026-12-11', amount: '-1' });
    expect(tx.counterpartyIban).toBeNull();
    expect(tx.counterpartyName).toBeNull();
    expect(tx.valueDate).toBe('2026-12-11');
  });

  it('Plaid-shaped raw: counterparty name from counterparties / payment_meta', () => {
    const d = extractBankDetails({
      amount: '-10',
      raw: {
        counterparties: [{ name: 'Starbucks', type: 'merchant' }],
        payment_meta: { reference_number: 'REF-9' },
        transaction_code: 'purchase',
      },
    });
    expect(d.counterparty_name).toBe('Starbucks');
    expect(d.end_to_end_id).toBe('REF-9');
    expect(d.bank_transaction_code).toBe('purchase');
  });

  it('pending snapshot uses the structured name when raw is present', () => {
    const snap = mapPendingSnapshot({
      supported: true,
      as_of: '2026-12-11T00:00:00Z',
      data: [{ date: '2026-12-11', amount: '-5', merchant: 'X', raw: { creditorName: 'ACME SRL' } }],
    });
    expect(snap.items[0]!.counterpartyName).toBe('ACME SRL');
  });
});
