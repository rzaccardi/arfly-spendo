import { describe, expect, it } from 'vitest';
import {
  extractBankDetails,
  mapFintableTransaction,
  mapPendingSnapshot,
  parseItalianTransferRemittance,
  cleanComposedText,
  normalizeText,
  extractInvoiceReferences,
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
  amount: '-1234.56',
  currency: 'EUR',
  description: 'Factura 77 FORNITORE ALFA',
  merchant: null,
  updated_at: '2026-12-11T10:00:00Z',
  raw: {
    transactionId: 'bank-tx-1',
    internalTransactionId: 'int-1',
    entryReference: 'NOTPROVIDED',
    bookingDate: '2026-12-11',
    valueDate: '2026-12-10',
    transactionAmount: { amount: '-1234.56', currency: 'EUR' },
    creditorName: 'FORNITORE ALFA SL',
    creditorAccount: { iban: 'ES91 2100 0418 4502 0005 1332' },
    creditorAgent: 'CAIXESBBXXX',
    debtorName: 'ACME COSTRUZIONI SRL',
    debtorAccount: { iban: OWN_IBAN },
    remittanceInformationUnstructured: 'Factura 77',
    remittanceInformationUnstructuredArray: ['Factura 77', 'Obra 1'],
    endToEndId: 'E2E-77-2026',
    bankTransactionCode: 'PMNT-ICDT-ESCT',
    proprietaryBankTransactionCode: 'TRF',
    purposeCode: 'SUPP',
    ultimateCreditor: 'FORNITORE ALFA',
  },
};

/** Incoming transfer: the payer is the debtor, the creditor is our own account. */
const incoming = {
  id: 'tx_in',
  date: '2026-12-11',
  amount: '3000.50',
  currency: 'EUR',
  description: 'BONIFICO ISTANTANEO',
  merchant: 'Cliente Beta',
  raw: {
    debtorName: 'CLIENTE BETA SRL',
    debtorAccount: { iban: CUSTOMER_IBAN },
    debtorAgent: { bic: 'COBADEFFXXX' },
    creditorName: 'ACME COSTRUZIONI SRL',
    creditorAccount: { iban: OWN_IBAN },
    remittanceInformationUnstructured: 'SAL 3 cantiere',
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
    creditorName: 'FORNITORE LUCE SPA',
    creditorId: 'IT11ZZZ0000000000000',
    mandateId: 'MND-0001',
    creditorAccount: { iban: SUPPLIER_IBAN },
  },
};

describe('Fintable mapper — provider raw payload', () => {
  it('outgoing payment: counterparty is the creditor (beneficiary)', () => {
    const tx = mapFintableTransaction(outgoing);
    expect(tx.counterpartyIban).toBe(SUPPLIER_IBAN);
    expect(tx.counterpartyName).toBe('Fornitore Alfa S.L.');
    expect(tx.valueDate).toBe('2026-12-10');
    expect(tx.amount).toBe('-1234.56');
    // the whole Fintable object is kept, provider payload included
    expect(tx.raw).toEqual(outgoing);

    const d = extractBankDetails(outgoing);
    expect(d).toMatchObject({
      direction: 'debit',
      counterparty_bic: 'CAIXESBBXXX',
      ultimate_counterparty_name: 'Fornitore Alfa',
      remittance_information: 'Factura 77',
      end_to_end_id: 'E2E-77-2026',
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
    expect(tx.counterpartyName).toBe('Cliente Beta S.r.l.');

    const d = extractBankDetails(incoming);
    expect(d.direction).toBe('credit');
    expect(d.counterparty_bic).toBe('COBADEFFXXX');
    expect(d.remittance_information).toBe('SAL 3 cantiere');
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
      raw: { creditorAccount: { iban: OWN_IBAN }, creditorName: 'ACME COSTRUZIONI SRL' },
    });
    expect(tx.counterpartyIban).toBeNull();
    expect(tx.counterpartyName).toBeNull();
  });

  it('raw absent: falls back to Fintable fields as before', () => {
    const tx = mapFintableTransaction({
      id: 'tx_plain',
      date: '2026-12-11',
      auth_date: '2026-12-10',
      amount: '-2000.00',
      currency: 'EUR',
      description: 'PAGAMENTO DELEGHE F24',
      merchant: 'Ente Pubblico',
      counterparty_iban: 'it60 x054 2811 1010 0000 0123 456',
    });
    expect(tx.counterpartyName).toBe('Ente Pubblico');
    expect(tx.counterpartyIban).toBe(OWN_IBAN);
    expect(tx.valueDate).toBe('2026-12-10');
    expect(tx.description).toBe('PAGAMENTO DELEGHE F24');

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
    expect(snap.items[0]!.counterpartyName).toBe('Acme S.r.l.');
  });
  it('UniCredit shape (Enable Banking, snake_case): only our own IBAN, never used', () => {
    const unicredit = {
      id: 'tx_uc',
      date: '2026-12-11',
      amount: '-3000.50',
      raw: {
        entry_reference: 'ENTRY-REF-0001',
        transaction_amount: { amount: '3000.500', currency: 'EUR' },
        debtor_account: { iban: OWN_IBAN },
        credit_debit_indicator: 'DBIT',
        status: 'BOOK',
        booking_date: '2026-12-11',
        value_date: '2026-12-11',
        remittance_information: [
          'DISPOSIZIONE DI BONIFICO BONIFICO ISTANTANEO DEL 11.12.2026 A  FORNITORE SRL PER  FATTURA 12 TRN  9999000011112222',
        ],
        creditor: null,
        creditor_account: null,
        bank_transaction_code: null,
      },
    };
    const tx = mapFintableTransaction(unicredit);
    expect(tx.counterpartyIban).toBeNull();
    // no structured name: taken from the remittance text
    expect(tx.counterpartyName).toBe('Fornitore S.r.l.');
    const d = extractBankDetails(unicredit);
    expect(d.direction).toBe('debit');
    expect(d.remittance_information).toContain('FATTURA 12');
    expect(d.entry_reference).toBe('ENTRY-REF-0001');
    expect(d.value_date).toBe('2026-12-11');

    // incoming: own IBAN sits on creditor_account and must not be used either
    const incomingUc = {
      ...unicredit,
      amount: '5000.00',
      raw: { ...unicredit.raw, credit_debit_indicator: 'CRDT', debtor_account: null, creditor_account: { iban: OWN_IBAN } },
    };
    expect(mapFintableTransaction(incomingUc).counterpartyIban).toBeNull();
  });

  it('Enable Banking objects: creditor { name }, creditor_agent { bic_fi }, code object', () => {
    const d = extractBankDetails({
      amount: '-10',
      raw: {
        credit_debit_indicator: 'DBIT',
        creditor: { name: 'FORNITORE SRL' },
        creditor_account: { iban: SUPPLIER_IBAN },
        creditor_agent: { bic_fi: 'BCITITMMXXX' },
        bank_transaction_code: { code: 'PMNT', sub_code: 'ESCT', description: 'Bonifico' },
        reference_number: 'RF18539007547034',
        note: 'nota banca',
      },
    });
    expect(d).toMatchObject({
      counterparty_name: 'Fornitore S.r.l.',
      counterparty_iban: SUPPLIER_IBAN,
      counterparty_bic: 'BCITITMMXXX',
      bank_transaction_code: 'PMNT-ESCT',
      remittance_information_structured: 'RF18539007547034',
      additional_information: 'nota banca',
    });
  });

  it('CaixaBank shape (GoCardless): structured names, no IBAN, CORE is not a reference', () => {
    const caixa = {
      id: 'tx_cx',
      date: '2026-12-11',
      amount: '-1234.56',
      merchant: 'FORNITORE ALFA SL -- ACME COSTRUZIONI SRL',
      raw: {
        transactionId: 'bank-0001',
        internalTransactionId: 'int-0001',
        valueDate: '2026-12-11',
        transactionAmount: { amount: '-1234.56', currency: 'EUR' },
        creditorName: 'FORNITORE ALFA SL',
        debtorName: 'ACME COSTRUZIONI SRL',
        remittanceInformationUnstructuredArray: ['Factura 77'],
        bankTransactionCode: 'PMNT',
        proprietaryBankTransactionCode: '67/6',
        endToEndId: 'CORE',
      },
    };
    const tx = mapFintableTransaction(caixa);
    expect(tx.counterpartyName).toBe('Fornitore Alfa S.L.'); // not Fintable's "A -- B" merchant
    expect(tx.counterpartyIban).toBeNull();
    const d = extractBankDetails(caixa);
    expect(d.remittance_information).toBe('Factura 77');
    expect(d.end_to_end_id).toBeNull();
    expect(d.provider_transaction_id).toBe('bank-0001');
    expect(d.proprietary_bank_transaction_code).toBe('67/6');
  });
  describe('Italian transfer remittance (UniCredit, no structured counterparty)', () => {
    // Same layout and spacing as the bank's text; names and numbers are invented.
    const OUT_TEXT =
      'DISPOSIZIONE DI BONIFICO BONIFICO ISTANTANEO DEL 09.12.2026 ALLE 12.54.15 A  STUDIO ROSSI SOCIETA  TRA PROFESSIONISTI A R.L. PER  SALDO FATTURA 154 E ACCONTO FATTURA 170 TRN  1191000000000001 COMM  0.5                   COMM SERV';
    const IN_TEXT =
      'BONIFICO A VOSTRO FAVORE BONIFICO ISTANTANEO DEL 11.12.2026 ALLE 14.59.28 DA  BETA HOLDING S.R.L. PER  Accordo del 11/12/2026 TRN  1091000000000002 COMM                                              COMM SERV';

    it('money out: beneficiary after "A", purpose after "PER", TRN', () => {
      expect(parseItalianTransferRemittance(OUT_TEXT, 'debit')).toEqual({
        counterpartyName: 'STUDIO ROSSI SOCIETA TRA PROFESSIONISTI A R.L.',
        purpose: 'SALDO FATTURA 154 E ACCONTO FATTURA 170',
        trn: '1191000000000001',
      });
    });

    it('money in: payer after "DA"; "BONIFICO A VOSTRO FAVORE" is not mistaken for a name', () => {
      expect(parseItalianTransferRemittance(IN_TEXT, 'credit')).toEqual({
        counterpartyName: 'BETA HOLDING S.R.L.',
        purpose: 'Accordo del 11/12/2026',
        trn: '1091000000000002',
      });
      expect(parseItalianTransferRemittance(IN_TEXT, 'debit')).toBeNull();
      expect(parseItalianTransferRemittance(OUT_TEXT, 'credit')).toBeNull();
    });

    it('other texts (F24, fees, SDD) are left alone', () => {
      expect(parseItalianTransferRemittance('PAGAMENTO DELEGHE F24', 'debit')).toBeNull();
      expect(parseItalianTransferRemittance('COMMISSIONI E SPESE', 'debit')).toBeNull();
      expect(parseItalianTransferRemittance(null, 'debit')).toBeNull();
    });

    it('feeds counterparty_name when the bank has no structured name, and says so', () => {
      const tx = {
        id: 'tx_uc2',
        date: '2026-12-11',
        amount: '5000.00',
        raw: {
          credit_debit_indicator: 'CRDT',
          creditor_account: { iban: OWN_IBAN },
          remittance_information: [IN_TEXT],
        },
      };
      const m = mapFintableTransaction(tx);
      expect(m.counterpartyName).toBe('Beta Holding S.r.l.');
      expect(m.counterpartyIban).toBeNull();
      const d = extractBankDetails(tx);
      expect(d.counterparty_name_source).toBe('remittance');
      expect(d.remittance_purpose).toBe('Accordo del 11/12/2026');
      expect(d.transaction_reference).toBe('1091000000000002');
    });

    it('a structured name always wins over the parsed one', () => {
      const d = extractBankDetails({
        amount: '-1',
        raw: { creditorName: 'NOME STRUTTURATO SRL', remittanceInformationUnstructured: OUT_TEXT },
      });
      expect(d.counterparty_name).toBe('Nome Strutturato S.r.l.');
      expect(d.counterparty_name_source).toBe('structured');
      expect(d.transaction_reference).toBe('1191000000000001');
    });
  });
  describe('text clean-up before saving', () => {
    it('collapses padding, odd spaces and control characters', () => {
      expect(normalizeText('  TRN  1191  COMM  0.5      COMM SERV\u00A0\t\n')).toBe('TRN 1191 COMM 0.5 COMM SERV');
      expect(normalizeText('Caf\u0065\u0301\u0007 ROMA')).toBe('Café ROMA');
    });

    it('drops our own name, empty pieces, stray dashes and repeats from composed texts', () => {
      expect(
        cleanComposedText('Factura 77 -- ACME COSTRUZIONI SRL -- FORNITORE ALFA SL', 'ACME COSTRUZIONI SRL'),
      ).toBe('Factura 77 -- FORNITORE ALFA SL');
      // own name with different punctuation / case, trailing "-" and an empty piece
      expect(
        cleanComposedText('ACME COSTRUZIONI, SRL - --  -- FORNITORE LUCE, S.A.', 'Acme Costruzioni Srl'),
      ).toBe('FORNITORE LUCE, S.A.');
      expect(cleanComposedText('NOV 2026 -- NOV 2026', null)).toBe('NOV 2026');
      expect(cleanComposedText('   ', null)).toBeNull();
    });

    it('mapper stores the cleaned description and merchant', () => {
      const tx = mapFintableTransaction({
        id: 'tx_clean',
        date: '2026-12-11',
        amount: '-150.00',
        description: 'Factura 77 -- ACME COSTRUZIONI SRL -- FORNITORE ALFA SL',
        merchant: 'FORNITORE ALFA SL -- ACME COSTRUZIONI SRL',
        raw: { debtorName: 'ACME COSTRUZIONI SRL', remittanceInformationUnstructuredArray: ['Factura   77'] },
      });
      expect(tx.description).toBe('Factura 77 -- FORNITORE ALFA SL');
      // no creditorName in raw: merchant fallback, without our own name
      expect(tx.counterpartyName).toBe('Fornitore Alfa S.L.');
      expect(extractBankDetails(tx.raw).remittance_information).toBe('Factura 77');
    });

    it('keeps the cleaned original when only our own name is there', () => {
      const tx = mapFintableTransaction({
        id: 'tx_own',
        date: '2026-12-11',
        amount: '-1',
        description: 'ACME COSTRUZIONI SRL',
        raw: { debtorName: 'ACME COSTRUZIONI SRL' },
      });
      expect(tx.description).toBe('ACME COSTRUZIONI SRL');
    });

    it('description without raw: only whitespace is cleaned', () => {
      const tx = mapFintableTransaction({ id: 't', date: '2026-12-11', amount: '-1', description: ' AMAZON   EU  ' });
      expect(tx.description).toBe('AMAZON EU');
    });
  });
  describe('invoice references from the remittance text', () => {
    it.each([
      ['Factura 183', ['183']],
      ['SALDO FATTURA 154 E ACCONTO FATTURA 170', ['154', '170']],
      ['FATTURE 12, 13 E 14', ['12', '13', '14']],
      ['Pagamento ft. n. 2026/0412', ['2026/0412']],
      ['Facturas FV-123 y FV-124', ['FV-123', 'FV-124']],
      ['Fatt.n°45/A del 3/11', ['45/A']],
      ['SALDO FATTURE DICEMBRE 2025', []],
      ['NOV 2026', []],
      ['GIROCONTO', []],
    ])('%s → %j', (text, refs) => {
      expect(extractInvoiceReferences(text)).toEqual(refs);
    });

    it('UniCredit: only the "PER" part is read, never the TRN or the fee', () => {
      const d = extractBankDetails({
        amount: '-2500.50',
        raw: {
          credit_debit_indicator: 'DBIT',
          remittance_information: [
            'DISPOSIZIONE DI BONIFICO BONIFICO ISTANTANEO DEL 09.12.2026 ALLE 12.54.15 A  FORNITORE ALFA SRL PER  SALDO FATTURA 154 E ACCONTO FATTURA 170 TRN  1191000000000001 COMM  0.5     COMM SERV',
          ],
        },
      });
      expect(d.invoice_references).toEqual(['154', '170']);
    });

    it('no remittance: empty list', () => {
      expect(extractBankDetails({ amount: '-1' }).invoice_references).toEqual([]);
    });
  });
});
