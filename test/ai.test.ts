import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { analyzeExport, chunkText } from '../src/ai/analyzer.js';
import { docxToText, extractText, htmlToText } from '../src/ai/extract.js';
import { CATEGORIES, LlmClient, parseClassification } from '../src/ai/llm.js';
import { abaValid, detectSensitive, describeCounts, ibanValid, luhnValid } from '../src/ai/sensitive.js';
import { toCsv } from '../src/lib/csv.js';
import { LINK_COLUMNS, LinkRow, MANIFEST_COLUMNS, ManifestRow } from '../src/lib/types.js';

const SECRET_TEXT = [
  'Loan application for Jane Example.',
  'SSN: 123-45-6789. DOB: 04/12/1985.',
  'Card on file 4111 1111 1111 1111 for the deposit.',
  'Wire to IBAN GB82 WEST 1234 5698 7654 32, routing 021000021, account number: 12345678.',
  'Patient MRN: A1234567. Contact jane@example.com or (312) 555-0199.',
].join('\n');

const RAW_VALUES = ['123-45-6789', '04/12/1985', '4111 1111 1111 1111', 'GB82 WEST 1234 5698 7654 32', '021000021', '12345678', 'A1234567', 'jane@example.com', '(312) 555-0199'];

// ---------------------------------------------------------------------------
// Sensitive data
// ---------------------------------------------------------------------------

test('checksum validators', () => {
  assert.equal(luhnValid('4111111111111111'), true);
  assert.equal(luhnValid('4111111111111112'), false);
  assert.equal(abaValid('021000021'), true);
  assert.equal(abaValid('123456789'), false);
  assert.equal(ibanValid('GB82 WEST 1234 5698 7654 32'), true);
  assert.equal(ibanValid('GB82 WEST 1234 5698 7654 33'), false);
});

test('finds and redacts every kind of sensitive value', () => {
  const d = detectSensitive(SECRET_TEXT);
  assert.equal(d.level, 'high');
  assert.deepEqual(d.counts, { SSN: 1, CARD: 1, IBAN: 1, ROUTING: 1, ACCOUNT: 1, MRN: 1, DOB: 1, EMAIL: 1, PHONE: 1 });
  for (const value of RAW_VALUES) assert.ok(!d.redacted.includes(value), `${value} must be redacted`);
  assert.match(d.redacted, /SSN: \[REDACTED:SSN\]/);
  assert.match(d.redacted, /Loan application for Jane Example\./, 'Ordinary text is kept');
  assert.equal(describeCounts(d.counts), 'SSN×1; CARD×1; IBAN×1; ROUTING×1; ACCOUNT×1; MRN×1; DOB×1; EMAIL×1; PHONE×1');
});

test('does not flag ordinary numbers', () => {
  const d = detectSensitive('Invoice 2024-001 for order 123456789, total $4,111.11, quantity 1234 5678 9012 3456, due 2026-01-31.');
  assert.deepEqual(d.counts, {});
  assert.equal(d.level, 'none');
});

test('contact details alone are medium, not high', () => {
  const d = detectSensitive('Questions? Email support@acme.example.');
  assert.equal(d.level, 'medium');
});

// ---------------------------------------------------------------------------
// Text extraction
// ---------------------------------------------------------------------------

function makeDocx(paragraphs: string[]): Uint8Array {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p.replace(/&/g, '&amp;')}</w:t></w:r></w:p>`).join('');
  return zipSync({
    '[Content_Types].xml': strToU8('<Types/>'),
    'word/document.xml': strToU8(`<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`),
  });
}

/** Builds a tiny valid one-page PDF with the given text. */
function makePdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

test('reads text from Word, PDF, HTML and plain files, and skips images', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'filelift-extract-'));
  await writeFile(path.join(dir, 'a.docx'), makeDocx(['Master Services Agreement', 'Fees & payment terms']));
  await writeFile(path.join(dir, 'b.pdf'), makePdf('Credit memo for loan 42'));
  await writeFile(path.join(dir, 'c.html'), '<html><style>x{}</style><p>Hello&nbsp;<b>there</b></p><p>Second</p></html>');
  await writeFile(path.join(dir, 'd.txt'), 'plain text');
  await writeFile(path.join(dir, 'e.png'), Buffer.from([0x89, 0x50]));

  assert.equal((await extractText(path.join(dir, 'a.docx'), 'a.docx'))?.text, 'Master Services Agreement\nFees & payment terms');
  const pdf = await extractText(path.join(dir, 'b.pdf'), 'b.pdf');
  assert.equal(pdf?.method, 'pdf');
  assert.match(pdf?.text ?? '', /Credit memo for loan 42/);
  assert.equal((await extractText(path.join(dir, 'c.html'), 'c.html'))?.text, 'Hello there\nSecond');
  assert.equal((await extractText(path.join(dir, 'd.txt'), 'd.txt'))?.text, 'plain text');
  assert.equal(await extractText(path.join(dir, 'e.png'), 'e.png'), null);
  assert.equal(htmlToText('<script>alert(1)</script>ok'), 'ok');
  assert.throws(() => docxToText(zipSync({ 'other.xml': strToU8('<x/>') })), /Not a Word document/);
});

// ---------------------------------------------------------------------------
// AI output handling
// ---------------------------------------------------------------------------

test('model replies are validated, not trusted', () => {
  assert.deepEqual(parseClassification('Sure! {"category":"invoice or receipt","summary":"An invoice.","containsPersonalData":false} Done.'), {
    category: 'Invoice or Receipt',
    summary: 'An invoice.',
    containsPersonalData: false,
  });
  assert.equal(parseClassification('{"category":"Secret Plans","summary":"x"}').category, 'Other');
  assert.equal(parseClassification(`{"category":"Other","summary":"${'a'.repeat(1000)}"}`).summary.length, 400);
  assert.throws(() => parseClassification('I cannot help with that.'), /did not return JSON/);
  assert.ok(CATEGORIES.includes('Loan or Credit Document'));
});

test('chunking keeps every word and overlaps chunks', () => {
  const text = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} talks about the loan terms.`).join(' ');
  const chunks = chunkText(text, 300, 50);
  assert.ok(chunks.length > 5);
  assert.ok(chunks.every((c) => c.length <= 300));
  assert.ok(chunks[chunks.length - 1].endsWith('Sentence number 59 talks about the loan terms.'));
  assert.deepEqual(chunkText('   '), []);
});

// ---------------------------------------------------------------------------
// End to end on an export folder
// ---------------------------------------------------------------------------

class FakeLlm implements LlmClient {
  public readonly name = 'Fake model';
  public prompts: string[] = [];
  public async complete(_system: string, user: string): Promise<string> {
    this.prompts.push(user);
    const category = /Loan application/.test(user) ? 'Loan or Credit Document' : /Agreement/.test(user) ? 'Contract or Agreement' : 'Other';
    return JSON.stringify({ category, summary: `Summary of ${category}.`, containsPersonalData: /REDACTED/.test(user) });
  }
}

function row(over: Partial<ManifestRow>): ManifestRow {
  return {
    kind: 'file', sourceId: '', contentDocumentId: '', versionNumber: '1', reasonForChange: '', isLatest: true, title: '', fileName: '',
    sizeBytes: 0, md5: 'm', localPath: '', parentId: '001000000000001AAA', parentObject: 'Account', createdDate: '', lastModifiedDate: '',
    isPrivate: false, status: 'exported', error: '', ...over,
  };
}

async function makeExport(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'filelift-analyze-'));
  const files: Array<[string, Buffer | Uint8Array | string]> = [
    ['files/Account/001/application__069A__v2.txt', SECRET_TEXT],
    ['files/Account/001/application__069A__v1.txt', 'Old draft with SSN 222-33-4444'],
    ['files/Account/001/msa__069B.docx', makeDocx(['Master Services Agreement between Acme and Globex.', 'Term: 3 years.'])],
    ['files/Account/001/logo__069C.png', Buffer.from([0x89, 0x50])],
  ];
  for (const [p, content] of files) {
    await mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await writeFile(path.join(dir, p), content);
  }
  const manifest = [
    row({ sourceId: '068A2', contentDocumentId: '069A', versionNumber: '2', title: 'application', fileName: 'application.txt', localPath: files[0][0], md5: 'a2' }),
    row({ sourceId: '068A1', contentDocumentId: '069A', versionNumber: '1', isLatest: false, title: 'application', fileName: 'application.txt', localPath: files[1][0], md5: 'a1' }),
    row({ sourceId: '068B', contentDocumentId: '069B', title: 'msa', fileName: 'msa.docx', localPath: files[2][0], md5: 'b' }),
    row({ sourceId: '068C', contentDocumentId: '069C', title: 'logo', fileName: 'logo.png', localPath: files[3][0], md5: 'c' }),
  ];
  const links: LinkRow[] = [
    { contentDocumentId: '069A', linkedEntityId: '001000000000001AAA', linkedObject: 'Account', shareType: 'V', visibility: 'AllUsers' },
    { contentDocumentId: '069A', linkedEntityId: 'a0B000000000001AAA', linkedObject: 'Loan__c', shareType: 'V', visibility: 'AllUsers' },
    { contentDocumentId: '069A', linkedEntityId: '005000000000001AAA', linkedObject: 'User', shareType: 'I', visibility: 'AllUsers' },
    { contentDocumentId: '069B', linkedEntityId: '001000000000001AAA', linkedObject: 'Account', shareType: 'V', visibility: 'AllUsers' },
  ];
  await writeFile(path.join(dir, 'manifest.csv'), toCsv(manifest, MANIFEST_COLUMNS));
  await writeFile(path.join(dir, 'links.csv'), toCsv(links, LINK_COLUMNS));
  return dir;
}

test('analyze: finds sensitive data, classifies redacted text only, and writes a report', async () => {
  const dir = await makeExport();
  const llm = new FakeLlm();
  const summary = await analyzeExport({ inputDir: dir, llm, maxChars: 6000, rag: true, ragExcludeSensitive: false, allVersions: false, concurrency: 2 });

  assert.equal(summary.analyzed, 3, 'The old version is skipped by default');
  assert.equal(summary.textExtracted, 2);
  assert.equal(summary.unsupported, 1);
  assert.equal(summary.sensitiveHigh, 1);
  assert.deepEqual(summary.categories, { 'Loan or Credit Document': 1, 'Contract or Agreement': 1 });

  assert.equal(llm.prompts.length, 2, 'Images are not sent to the model');
  for (const prompt of llm.prompts) {
    for (const value of RAW_VALUES) assert.ok(!prompt.includes(value), `Prompt leaked ${value}`);
  }

  const csv = await readFile(summary.csvPath, 'utf8');
  assert.match(csv, /application\.txt.*high.*SSN×1/);
  const report = await readFile(summary.reportPath, 'utf8');
  assert.match(report, /High-sensitivity documents/);
  assert.ok(!report.includes('123-45-6789'), 'The report never shows values');

  const corpus = (await readFile(path.join(dir, 'rag', 'corpus.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  const loanChunk = corpus.find((c) => c.metadata.contentDocumentId === '069A');
  assert.deepEqual(loanChunk.metadata.linkedRecordIds, ['001000000000001AAA', 'a0B000000000001AAA'], 'User links are left out');
  assert.equal(loanChunk.metadata.category, 'Loan or Credit Document');
  assert.ok(!JSON.stringify(corpus).includes('123-45-6789'), 'The corpus holds redacted text only');
});

test('analyze: cache avoids repeat AI calls, and sensitive documents can be kept out of the corpus', async () => {
  const dir = await makeExport();
  const llm = new FakeLlm();
  await analyzeExport({ inputDir: dir, llm, maxChars: 6000, rag: false, ragExcludeSensitive: false, allVersions: false, concurrency: 1 });
  const before = llm.prompts.length;
  const again = await analyzeExport({ inputDir: dir, llm, maxChars: 6000, rag: true, ragExcludeSensitive: true, allVersions: false, concurrency: 1 });
  assert.equal(llm.prompts.length, before, 'Unchanged files are not sent again');
  assert.equal(again.categories['Loan or Credit Document'], 1, 'Cached categories are reused');

  const corpus = await readFile(path.join(dir, 'rag', 'corpus.jsonl'), 'utf8');
  assert.ok(!corpus.includes('069A'), 'The high-sensitivity loan application is excluded');
  assert.ok(corpus.includes('069B'));
});

test('analyze: works without AI, and --all-versions includes history', async () => {
  const dir = await makeExport();
  const summary = await analyzeExport({ inputDir: dir, maxChars: 6000, rag: false, ragExcludeSensitive: false, allVersions: true, concurrency: 2 });
  assert.equal(summary.analyzed, 4);
  assert.equal(summary.sensitiveHigh, 2, 'The old draft also contains an SSN');
  assert.deepEqual(summary.categories, {});
  assert.equal(summary.aiModel, '');
});
