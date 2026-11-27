/**
 * Local, rule-based detection of sensitive data. Runs on the user's machine; nothing is sent anywhere.
 * Each detector validates its matches (checksums, keyword context) to keep false positives low.
 */

export type SensitiveLevel = 'high' | 'medium' | 'none';

export interface Detector {
  type: string;
  label: string;
  level: Exclude<SensitiveLevel, 'none'>;
  find(text: string): Array<{ start: number; end: number }>;
}

export interface Detection {
  counts: Record<string, number>;
  level: SensitiveLevel;
  /** Text with every match replaced by [REDACTED:TYPE]. */
  redacted: string;
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

export function abaValid(digits: string): boolean {
  if (!/^\d{9}$/.test(digits)) return false;
  const d = digits.split('').map(Number);
  const sum = 3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8]);
  return sum % 10 === 0 && sum > 0;
}

export function ibanValid(iban: string): boolean {
  const s = iban.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const value = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

function allMatches(text: string, re: RegExp, accept: (m: RegExpExecArray) => boolean = () => true, group = 0): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m: RegExpExecArray | null;
  while ((m = global.exec(text)) !== null) {
    if (accept(m)) {
      const value = m[group];
      const start = m.index + m[0].indexOf(value);
      out.push({ start, end: start + value.length });
    }
    if (m[0].length === 0) global.lastIndex++;
  }
  return out;
}

export const DETECTORS: Detector[] = [
  {
    type: 'SSN',
    label: 'US Social Security number',
    level: 'high',
    find: (t) => allMatches(t, /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/),
  },
  {
    type: 'CARD',
    label: 'Payment card number',
    level: 'high',
    find: (t) => allMatches(t, /\b[3-6]\d{3}(?:[ -]?\d{3,4}){2,4}\b/, (m) => luhnValid(m[0].replace(/[ -]/g, ''))),
  },
  {
    type: 'IBAN',
    label: 'International bank account (IBAN)',
    level: 'high',
    find: (t) => allMatches(t, /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/, (m) => ibanValid(m[0])),
  },
  {
    type: 'ROUTING',
    label: 'US bank routing number',
    level: 'high',
    find: (t) => allMatches(t, /\b(?:routing|aba|rtn)\b[^0-9\n]{0,20}(\d{9})\b/i, (m) => abaValid(m[1]), 1),
  },
  {
    type: 'ACCOUNT',
    label: 'Bank account number',
    level: 'high',
    find: (t) => allMatches(t, /\b(?:account|acct)\s*(?:no\.?|number|#)\s*[:#]?\s*(\d{6,17})\b/i, () => true, 1),
  },
  {
    type: 'MRN',
    label: 'Medical record number',
    level: 'high',
    find: (t) => allMatches(t, /\b(?:MRN|medical record (?:no\.?|number|#))\s*[:#]?\s*([A-Z0-9-]{5,15})\b/i, () => true, 1),
  },
  {
    type: 'DOB',
    label: 'Date of birth',
    level: 'medium',
    find: (t) =>
      allMatches(
        t,
        /\b(?:DOB|D\.O\.B\.|date of birth|born on)\s*[:\-]?\s*((?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})|(?:\d{4}-\d{2}-\d{2})|(?:[A-Z][a-z]+ \d{1,2},? \d{4}))/i,
        () => true,
        1
      ),
  },
  {
    type: 'EMAIL',
    label: 'Email address',
    level: 'medium',
    find: (t) => allMatches(t, /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/),
  },
  {
    type: 'PHONE',
    label: 'Phone number',
    level: 'medium',
    find: (t) => allMatches(t, /(?<![\d-])(?:\+?1[ .-]?)?\(?[2-9]\d{2}\)?[ .-]\d{3}[ .-]\d{4}(?![\d-])/),
  },
];

const TYPE_ORDER = new Map(DETECTORS.map((d, i) => [d.type, i]));

/** Finds sensitive values and returns counts plus a redacted copy of the text. Values themselves are never returned. */
export function detectSensitive(text: string): Detection {
  const spans: Array<{ start: number; end: number; type: string }> = [];
  const counts: Record<string, number> = {};
  for (const detector of DETECTORS) {
    for (const span of detector.find(text)) {
      // An earlier, more specific detector already covers this text.
      if (spans.some((s) => span.start < s.end && span.end > s.start)) continue;
      spans.push({ ...span, type: detector.type });
      counts[detector.type] = (counts[detector.type] ?? 0) + 1;
    }
  }
  spans.sort((a, b) => b.start - a.start);
  let redacted = text;
  for (const s of spans) redacted = redacted.slice(0, s.start) + `[REDACTED:${s.type}]` + redacted.slice(s.end);

  const levels = Object.keys(counts).map((t) => DETECTORS[TYPE_ORDER.get(t) ?? 0].level);
  const level: SensitiveLevel = levels.includes('high') ? 'high' : levels.length ? 'medium' : 'none';
  return { counts, level, redacted };
}

export function describeCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .sort((a, b) => (TYPE_ORDER.get(a[0]) ?? 0) - (TYPE_ORDER.get(b[0]) ?? 0))
    .map(([type, n]) => `${type}×${n}`)
    .join('; ');
}
