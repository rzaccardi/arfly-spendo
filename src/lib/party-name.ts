/**
 * Consistent casing for counterparty names. Banks send names in capitals, in lower case or mixed at
 * random ("ACME COSTRUZIONI SRL", "Acme Costruzioni srl", "NOMEBRAND Painting"). This turns them
 * into one readable form: "Acme Costruzioni S.r.l.", "Nomebrand Painting".
 *
 * Rules, word by word:
 * - legal forms get their usual spelling (SRL → S.r.l., SPA → S.p.A., SL → S.L., GMBH → GmbH, ...);
 * - words already in mixed case ("McDonald", "iPhone") are kept;
 * - likely acronyms are kept in capitals: no vowel (XK, BT, PLM) or up to 3 letters with at most
 *   one vowel (BBV, CGT), except a few common short words;
 * - linking words inside a name are lower case (di, de, del, y, e, tra, a, ...);
 * - everything else is capitalised, also after an apostrophe or a hyphen (D'Angelo, Jean-Pierre);
 * - words with digits are left alone.
 * It is a heuristic for display and matching; the bank's original text stays in the raw payload.
 */

const LEGAL_FORMS: Record<string, string> = {
  SRL: 'S.r.l.',
  SRLS: 'S.r.l.s.',
  SPA: 'S.p.A.',
  SAPA: 'S.a.p.a.',
  SNC: 'S.n.c.',
  SAS: 'S.a.s.',
  SS: 'S.s.',
  STP: 'S.t.p.',
  SCARL: 'S.c.a r.l.',
  SCRL: 'S.c.r.l.',
  RL: 'r.l.',
  SL: 'S.L.',
  SLU: 'S.L.U.',
  SA: 'S.A.',
  SAU: 'S.A.U.',
  SLL: 'S.L.L.',
  SC: 'S.C.',
  CB: 'C.B.',
  GMBH: 'GmbH',
  AG: 'AG',
  KG: 'KG',
  LTD: 'Ltd',
  LLC: 'LLC',
  INC: 'Inc.',
  PLC: 'PLC',
  BV: 'B.V.',
  NV: 'N.V.',
  SARL: 'S.à r.l.',
  SAS_FR: 'SAS',
};

const LOWER_WORDS = new Set([
  'a',
  'al',
  'da',
  'dal',
  'de',
  'dei',
  'degli',
  'del',
  'della',
  'delle',
  'der',
  'di',
  'do',
  'dos',
  'du',
  'e',
  'ed',
  'el',
  'en',
  'et',
  'for',
  'in',
  'la',
  'las',
  'le',
  'lo',
  'los',
  'of',
  'per',
  'the',
  'tra',
  'und',
  'van',
  'von',
  'y',
]);

/** Short capitalised words that are words, not acronyms. */
const SHORT_WORDS = new Set(['SAN', 'LUZ', 'BAR', 'SUR', 'MAR', 'SOL', 'RIO', 'VIA', 'SAL', 'PAZ', 'CRUZ']);

const VOWELS = /[AEIOUÀÈÉÌÒÙÁÍÓÚÜ]/g;

function legalForm(word: string): string | null {
  const key = word.replace(/\./g, '').toUpperCase();
  if (!key || /[^A-Z]/.test(key)) return null;
  // single letters with dots ("S.") are not legal forms on their own
  return LEGAL_FORMS[key] ?? null;
}

function capitalise(word: string): string {
  return word
    .toLowerCase()
    .replace(/(^|['’\-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

function isAcronym(letters: string): boolean {
  const upper = letters.toUpperCase();
  const vowels = (upper.match(VOWELS) ?? []).length;
  if (vowels === 0) return letters.length <= 5;
  return letters.length <= 3 && vowels <= 1 && !SHORT_WORDS.has(upper);
}

function formatWord(word: string, index: number): string {
  // keep leading/trailing punctuation (commas, parentheses) around the word
  const m = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}.]*)$/u.exec(word);
  if (!m) return word;
  const [, pre, core, post] = m as unknown as [string, string, string, string];
  if (!core) return word;

  const legal = legalForm(core);
  if (legal && index > 0) return pre + legal + post;
  if (/\d/.test(core)) return word;

  const letters = core.replace(/[^\p{L}]/gu, '');
  if (!letters) return word;
  const isUpper = letters === letters.toUpperCase();
  const isLower = letters === letters.toLowerCase();
  if (!isUpper && !isLower) return word; // deliberate mixed case

  if (index > 0 && LOWER_WORDS.has(core.toLowerCase())) return pre + core.toLowerCase() + post;
  if (isUpper && core.includes('.') && !/[\p{L}]{2,}/u.test(core)) return word; // initials "J.P."
  if (isUpper && isAcronym(letters)) return word;
  return pre + capitalise(core) + post;
}

export function formatPartyName(name: string | null): string | null {
  if (!name) return name;
  const words = name.trim().split(/\s+/);
  if (words.length === 0) return name;
  return words.map((w, i) => formatWord(w, i)).join(' ');
}
