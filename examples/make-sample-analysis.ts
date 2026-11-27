// Builds examples/sample-analysis/ from invented demo documents and a stand-in AI model,
// so the README can show what `sf filelift analyze` produces. Run: npx tsx examples/make-sample-analysis.ts
import { mkdir, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { analyzeExport } from '../src/ai/analyzer.js';
import { LlmClient } from '../src/ai/llm.js';
import { toCsv } from '../src/lib/csv.js';
import { LINK_COLUMNS, LinkRow, MANIFEST_COLUMNS, ManifestRow } from '../src/lib/types.js';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'sample-analysis');

const docx = (lines: string[]): Uint8Array =>
  zipSync({ 'word/document.xml': strToU8(`<w:document><w:body>${lines.map((l) => `<w:p><w:r><w:t>${l}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`) });

const docs: Array<{ id: string; doc: string; obj: string; parent: string; title: string; ext: string; content: string | Uint8Array; category: string; summary: string }> = [
  { id: '068S1', doc: '069S1', obj: 'Loan__c', parent: 'a0B000000000001AAA', title: 'Loan Application - Example Borrower', ext: 'txt', content: 'Commercial loan application.\nApplicant SSN: 123-45-6789. DOB: 04/12/1985.\nOperating account number: 12345678, routing 021000021.', category: 'Loan or Credit Document', summary: 'Commercial loan application with applicant identity and banking details.' },
  { id: '068S2', doc: '069S2', obj: 'Account', parent: '001000000000001AAA', title: 'Master Services Agreement', ext: 'docx', content: docx(['Master Services Agreement between Acme Corp and Globex Inc.', 'Term: 36 months. Fees are invoiced quarterly.']), category: 'Contract or Agreement', summary: 'Three-year services agreement between two companies with quarterly invoicing.' },
  { id: '068S3', doc: '069S3', obj: 'Case', parent: '500000000000001AAA', title: 'Customer email - billing question', ext: 'eml', content: 'From: customer@example.com\nSubject: Billing question\n\nPlease call me at (312) 555-0199 about invoice 2024-118.', category: 'Correspondence', summary: 'Customer email asking for a call back about an invoice.' },
  { id: '068S4', doc: '069S4', obj: 'Case', parent: '500000000000002AAA', title: 'Claim intake notes', ext: 'txt', content: 'Patient MRN: A1234567. Card on file 4111 1111 1111 1111 for the co-pay.', category: 'Medical or Health Record', summary: 'Claim intake notes referencing a patient record and a stored payment card.' },
  { id: '068S5', doc: '069S5', obj: 'Opportunity', parent: '006000000000001AAA', title: 'Q3 Pricing Proposal', ext: 'html', content: '<h1>Pricing proposal</h1><p>Enterprise tier, 500 seats, 12% multi-year discount.</p>', category: 'Quote or Proposal', summary: 'Enterprise pricing proposal with a multi-year discount.' },
  { id: '068S6', doc: '069S6', obj: 'Account', parent: '001000000000001AAA', title: 'Company logo', ext: 'png', content: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), category: '', summary: '' },
];

class DemoModel implements LlmClient {
  public readonly name = 'demo model';
  public async complete(_s: string, user: string): Promise<string> {
    const d = docs.find((x) => user.includes(`File name: ${x.title}.${x.ext}`));
    return JSON.stringify({ category: d?.category ?? 'Other', summary: d?.summary ?? '', containsPersonalData: /REDACTED/.test(user) });
  }
}

await rm(dir, { recursive: true, force: true });
const manifest: ManifestRow[] = [];
const links: LinkRow[] = [];
for (const d of docs) {
  const localPath = `files/${d.obj}/${d.parent}/${d.title}__${d.doc}.${d.ext}`;
  await mkdir(path.dirname(path.join(dir, localPath)), { recursive: true });
  await writeFile(path.join(dir, localPath), d.content);
  manifest.push({ kind: 'file', sourceId: d.id, contentDocumentId: d.doc, versionNumber: '1', reasonForChange: '', isLatest: true, title: d.title, fileName: `${d.title}.${d.ext}`, sizeBytes: 0, md5: d.id, localPath, parentId: d.parent, parentObject: d.obj, createdDate: '', lastModifiedDate: '', isPrivate: false, status: 'exported', error: '' });
  links.push({ contentDocumentId: d.doc, linkedEntityId: d.parent, linkedObject: d.obj, shareType: 'V', visibility: 'AllUsers' });
}
await writeFile(path.join(dir, 'manifest.csv'), toCsv(manifest, MANIFEST_COLUMNS));
await writeFile(path.join(dir, 'links.csv'), toCsv(links, LINK_COLUMNS));
const summary = await analyzeExport({ inputDir: dir, llm: new DemoModel(), maxChars: 6000, rag: true, ragExcludeSensitive: false, allVersions: false, concurrency: 2, reportNote: 'Sample data · invented demo documents and a stand-in model, for illustration' });
console.log(summary);
