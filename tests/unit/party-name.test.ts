import { describe, expect, it } from 'vitest';
import { formatPartyName } from '../../src/lib/party-name.js';
import { mapFintableTransaction } from '../../src/providers/fintable/mapper.js';

describe('formatPartyName — consistent casing of counterparty names', () => {
  it.each([
    ['ACME COSTRUZIONI SRL', 'Acme Costruzioni S.r.l.'],
    ['Acme Costruzioni srl', 'Acme Costruzioni S.r.l.'],
    ['FORNITORE ALFA SPA', 'Fornitore Alfa S.p.A.'],
    ['RECICLAJES Y DERRIBOS SANTA BARBARA, S.A.', 'Reciclajes y Derribos Santa Barbara, S.A.'],
    ['SERVICIOS DE REPARACION E INSTALACIONES S.L', 'Servicios de Reparacion e Instalaciones S.L.'],
    ['ROSSI, MARIO LUIGI', 'Rossi, Mario Luigi'],
    ['STUDIO BETA SOCIETA TRA PROFESSIONISTI A R.L.', 'Studio Beta Societa tra Professionisti a r.l.'],
    ["D'ANGELO JEAN-PIERRE", "D'Angelo Jean-Pierre"],
    ['NOMEBRAND Painting', 'Nomebrand Painting'],
    ['ALFA GMBH', 'Alfa GmbH'],
  ])('%s → %s', (input, expected) => {
    expect(formatPartyName(input)).toBe(expected);
  });

  it('keeps acronyms, deliberate mixed case and words with digits', () => {
    expect(formatPartyName('XK HOLDING S.R.L.')).toBe('XK Holding S.r.l.');
    expect(formatPartyName('BT COLORI SRL')).toBe('BT Colori S.r.l.');
    expect(formatPartyName('STUDIO PLM')).toBe('Studio PLM');
    expect(formatPartyName('McDonald Italia SPA')).toBe('McDonald Italia S.p.A.');
    expect(formatPartyName('BAR 2000 SNC')).toBe('Bar 2000 S.n.c.');
    expect(formatPartyName(null)).toBeNull();
  });

  it('the mapper re-cases the counterparty and the names inside the description, not the causale', () => {
    const tx = mapFintableTransaction({
      id: 'tx_case',
      date: '2026-12-11',
      amount: '-10',
      description: 'Factura 77 PAGO -- ACME COSTRUZIONI SRL -- FORNITORE ALFA SL',
      raw: { creditorName: 'FORNITORE ALFA SL', debtorName: 'ACME COSTRUZIONI SRL' },
    });
    expect(tx.counterpartyName).toBe('Fornitore Alfa S.L.');
    expect(tx.description).toBe('Factura 77 PAGO -- Fornitore Alfa S.L.');
  });
});
