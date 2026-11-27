import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DownloadResult, InsertResult, OrgClient, withRetry, HttpError } from '../src/lib/client.js';
import { parseCsv, parseCsvObjects, toCsv } from '../src/lib/csv.js';
import { exportFiles, assertObjectName, sinceLiteral } from '../src/lib/exporter.js';
import { importFiles, IdMap, buildUnits } from '../src/lib/importer.js';
import { relativePath, sanitize, splitExtension } from '../src/lib/paths.js';
import { ManifestRow } from '../src/lib/types.js';
import { chunk, runPool } from '../src/lib/pool.js';

const md5 = (b: Buffer | string): string => createHash('md5').update(b).digest('hex');

const ACC1 = '001000000000001AAA';
const ACC2 = '001000000000002AAA';
const CASE1 = '500000000000001AAA';
const USER1 = '005000000000001AAA';

const PDF = Buffer.from('%PDF-1.7 signed contract');
const PNG = Buffer.from('\x89PNG fake image bytes');
const ATT = Buffer.from('legacy attachment body');
const PDF_V1 = Buffer.from('%PDF-1.7 draft contract');

/** In-memory org. Records every query, download, upload and insert. */
class FakeOrg implements OrgClient {
  public queries: string[] = [];
  public uploads: Array<{ fields: Record<string, unknown>; bytes: Buffer }> = [];
  public inserts: Array<{ sobject: string; records: Array<Record<string, unknown>> }> = [];
  public failDownloads = new Set<string>();
  public badChecksum = new Set<string>();
  private uploadCount = 0;

  public versions = [
    { Id: '068000000000001AAA', ContentDocumentId: '069000000000001AAA', Title: 'Signed: Contract', PathOnClient: 'contract.pdf', FileExtension: 'pdf', ContentSize: PDF.length, Checksum: md5(PDF), CreatedDate: '2023-03-01T10:00:00.000+0000', LastModifiedDate: '2023-03-02T10:00:00.000+0000', VersionNumber: '1', ReasonForChange: null as string | null, IsLatest: true },
    { Id: '068000000000002AAA', ContentDocumentId: '069000000000002AAA', Title: 'Site photo', PathOnClient: 'photo.png', FileExtension: 'png', ContentSize: PNG.length, Checksum: md5(PNG), CreatedDate: '2024-01-01T10:00:00.000+0000', LastModifiedDate: '2024-01-01T10:00:00.000+0000', VersionNumber: '1', ReasonForChange: null as string | null, IsLatest: true },
  ];
  public links = [
    { ContentDocumentId: '069000000000001AAA', LinkedEntityId: USER1, ShareType: 'I', Visibility: 'AllUsers' },
    { ContentDocumentId: '069000000000001AAA', LinkedEntityId: ACC1, ShareType: 'V', Visibility: 'AllUsers' },
    { ContentDocumentId: '069000000000001AAA', LinkedEntityId: CASE1, ShareType: 'C', Visibility: 'InternalUsers' },
    { ContentDocumentId: '069000000000002AAA', LinkedEntityId: ACC2, ShareType: 'V', Visibility: 'AllUsers' },
  ];
  public attachments = [{ Id: '00P000000000001AAA', ParentId: CASE1, Name: 'old-email.eml', BodyLength: ATT.length, IsPrivate: false, CreatedDate: '2019-05-05T00:00:00.000+0000', LastModifiedDate: '2019-05-05T00:00:00.000+0000' }];
  public documents = [
    { Id: '015000000000001AAA', Name: 'Brand Guidelines', Type: 'pdf', BodyLength: PDF.length, FolderId: '00l000000000001AAA', Folder: { Name: 'Marketing' }, CreatedDate: '2018-01-01T00:00:00.000+0000', LastModifiedDate: '2018-01-01T00:00:00.000+0000' },
  ];
  public notes = [{ Id: '002000000000001AAA', ParentId: ACC1, Title: 'Call notes', Body: 'Customer asked for, "net 30" terms.\nFollow up.', IsPrivate: true, CreatedDate: '2020-01-01T00:00:00.000+0000', LastModifiedDate: '2020-01-01T00:00:00.000+0000' }];

  public content = new Map<string, Buffer>([
    ['068000000000001AAA', PDF],
    ['068000000000002AAA', PNG],
    ['00P000000000001AAA', ATT],
    ['015000000000001AAA', PDF],
  ]);

  /** Gives the contract a draft first version, so it has two versions. */
  public addContractHistory(): void {
    this.versions[0].VersionNumber = '2';
    this.versions[0].ReasonForChange = 'Signed copy';
    this.versions.push({
      ...this.versions[0],
      Id: '068000000000003AAA',
      VersionNumber: '1',
      ReasonForChange: null,
      IsLatest: false,
      ContentSize: PDF_V1.length,
      Checksum: md5(PDF_V1),
      CreatedDate: '2023-02-01T10:00:00.000+0000',
      LastModifiedDate: '2023-02-01T10:00:00.000+0000',
    });
    this.content.set('068000000000003AAA', PDF_V1);
  }

  public async keyPrefixes(): Promise<Map<string, string>> {
    return new Map([['001', 'Account'], ['500', 'Case'], ['005', 'User'], ['068', 'ContentVersion'], ['069', 'ContentDocument']]);
  }

  public async query<T extends Record<string, unknown>>(soql: string): Promise<T[]> {
    this.queries.push(soql);
    const ids = (soql.match(/IN \(([^)]*)\)/)?.[1] ?? '').split(',').map((s) => s.replace(/'/g, '').trim());
    if (/FROM ContentDocumentLink WHERE LinkedEntityId IN \(SELECT Id FROM (\w+)\)/.test(soql)) {
      const object = RegExp.$1;
      const prefix = object === 'Account' ? '001' : object === 'Case' ? '500' : 'xxx';
      return this.links.filter((l) => l.LinkedEntityId.startsWith(prefix)) as unknown as T[];
    }
    if (/FROM ContentDocumentLink/.test(soql)) return this.links.filter((l) => ids.includes(l.ContentDocumentId)) as unknown as T[];
    if (/FROM ContentVersion WHERE Id = '(\w+)'/.test(soql)) {
      const id = RegExp.$1;
      const up = this.uploads[Number(id.slice(-3)) - 1];
      const bad = this.badChecksum.has(String(up.fields.Title)) || this.badChecksum.has(String(up.fields.ReasonForChange));
      return [{ ContentDocumentId: (up.fields.ContentDocumentId as string) ?? `069NEW${id.slice(-3)}`, Checksum: bad ? 'deadbeef' : md5(up.bytes) }] as unknown as T[];
    }
    if (/FROM ContentVersion/.test(soql)) {
      let rows = this.versions;
      if (/IsLatest = true/.test(soql)) rows = rows.filter((v) => v.IsLatest);
      if (/ContentDocumentId IN/.test(soql)) rows = rows.filter((v) => ids.includes(v.ContentDocumentId));
      if (/ORDER BY/.test(soql)) rows = [...rows].sort((a, b) => a.ContentDocumentId.localeCompare(b.ContentDocumentId) || Number(a.VersionNumber) - Number(b.VersionNumber));
      if (/LastModifiedDate >= 2024-01-01/.test(soql)) rows = rows.filter((v) => v.LastModifiedDate >= '2024-01-01');
      return rows as unknown as T[];
    }
    if (/FROM Attachment/.test(soql)) return this.attachments as unknown as T[];
    if (/FROM Note/.test(soql)) return this.notes as unknown as T[];
    if (/FROM Document WHERE Url = null/.test(soql)) return this.documents as unknown as T[];
    return [];
  }

  public async download(apiPath: string, destination: string): Promise<DownloadResult> {
    const id = apiPath.split('/')[2];
    if (this.failDownloads.has(id)) throw new HttpError(500, 'Server error');
    const bytes = this.content.get(id)!;
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
    return { bytes: bytes.length, md5: md5(bytes) };
  }

  public async uploadContentVersion(fields: Record<string, unknown>, filePath: string): Promise<string> {
    this.uploads.push({ fields, bytes: await readFile(filePath) });
    this.uploadCount++;
    return `068NEW000000000${String(this.uploadCount).padStart(3, '0')}`;
  }

  public async insert(sobject: string, records: Array<Record<string, unknown>>): Promise<InsertResult[]> {
    this.inserts.push({ sobject, records });
    return records.map((_, i) => ({ success: true, id: `${sobject === 'Note' ? '002' : '06A'}NEW${i}` }));
  }
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'filelift-'));
}

async function readManifest(dir: string): Promise<Array<Record<string, string>>> {
  return parseCsvObjects(await readFile(path.join(dir, 'manifest.csv'), 'utf8'));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

test('csv round-trips quotes, commas and line breaks', () => {
  const rows = [{ a: 'plain', b: 'has, comma' }, { a: 'has "quotes"', b: 'line\nbreak' }];
  const text = toCsv(rows, ['a', 'b']);
  assert.deepEqual(parseCsvObjects(text), rows);
  assert.deepEqual(parseCsv('﻿x,y\r\n1,2\r\n'), [['x', 'y'], ['1', '2']]);
});

test('sanitize makes names safe for every operating system', () => {
  assert.equal(sanitize('Q1: Report/Final?*.pdf'), 'Q1_ Report_Final__.pdf');
  assert.equal(sanitize('   '), 'untitled');
  assert.equal(sanitize('...hidden'), 'hidden');
  assert.equal(sanitize('x'.repeat(300)).length, 100);
});

test('paths keep files under their record and never collide', () => {
  assert.equal(relativePath('file', 'Account', ACC1, 'Contract', '069X', 'pdf'), `files/Account/${ACC1}/Contract__069X.pdf`);
  assert.equal(relativePath('note', '', '', 'n', '002X', 'txt'), 'notes/Unlinked/none/n__002X.txt');
  assert.deepEqual(splitExtension('archive.tar.gz'), { base: 'archive.tar', ext: 'gz' });
  assert.deepEqual(splitExtension('README'), { base: 'README', ext: '' });
});

test('input validation blocks SOQL injection and bad dates', () => {
  assert.equal(assertObjectName('Loan__c'), 'Loan__c');
  assert.throws(() => assertObjectName("Account WHERE Name = 'x'"));
  assert.equal(sinceLiteral('2024-01-31'), '2024-01-31T00:00:00Z');
  assert.throws(() => sinceLiteral('31/01/2024'));
});

test('pool respects the concurrency limit and chunk splits evenly', async () => {
  let active = 0;
  let peak = 0;
  await runPool([1, 2, 3, 4, 5, 6, 7], 3, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
  });
  assert.equal(peak, 3);
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test('withRetry retries server errors, refreshes once on 401, and gives up on 400', async () => {
  let calls = 0;
  let refreshes = 0;
  const value = await withRetry(
    async () => {
      calls++;
      if (calls === 1) throw new HttpError(401, 'expired');
      if (calls === 2) throw new HttpError(503, 'busy');
      return 'ok';
    },
    async () => {
      refreshes++;
    }
  );
  assert.equal(value, 'ok');
  assert.equal(refreshes, 1);
  await assert.rejects(withRetry(async () => { throw new HttpError(400, 'bad'); }, async () => {}), /bad/);
});

test('IdMap matches 15- and 18-character Ids and ignores headers', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'map.csv');
  await writeFile(file, `oldId,newId\n${ACC1},001NEW000000001AAA\n${CASE1.slice(0, 15)},500NEW000000001AAA\n`);
  const map = await IdMap.load([file]);
  assert.equal(map.size, 2);
  assert.equal(map.get(ACC1.slice(0, 15)), '001NEW000000001AAA');
  assert.equal(map.get(CASE1), '500NEW000000001AAA');
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

test('export writes every item under its record with a verified manifest', async () => {
  const org = new FakeOrg();
  const dir = await tempDir();
  const summary = await exportFiles(org, { outputDir: dir, include: ['file', 'attachment', 'note'], objects: [], concurrency: 2, resume: false });

  assert.deepEqual(summary.exported, { file: 2, attachment: 1, note: 1, document: 0 });
  assert.deepEqual(summary.byObject, { Account: 3, Case: 1 });
  assert.equal(summary.failed, 0);
  assert.equal(summary.links, 4);

  const manifest = await readManifest(dir);
  const contract = manifest.find((r) => r.sourceId === '068000000000001AAA')!;
  assert.equal(contract.parentObject, 'Account', 'User owner link is not chosen as the folder');
  assert.equal(contract.localPath, `files/Account/${ACC1}/Signed_ Contract__069000000000001AAA.pdf`);
  assert.equal(contract.md5, md5(PDF));
  assert.equal((await readFile(path.join(dir, ...contract.localPath.split('/')))).toString(), PDF.toString());

  const note = manifest.find((r) => r.kind === 'note')!;
  assert.equal(note.isPrivate, 'true');
  assert.equal(await readFile(path.join(dir, ...note.localPath.split('/')), 'utf8'), org.notes[0].Body);

  const links = parseCsvObjects(await readFile(path.join(dir, 'links.csv'), 'utf8'));
  assert.equal(links.filter((l) => l.contentDocumentId === '069000000000001AAA').length, 3);
  await stat(path.join(dir, 'summary.json'));
});

test('export by object uses a semi-join and filters attachments by parent type', async () => {
  const org = new FakeOrg();
  const dir = await tempDir();
  await exportFiles(org, { outputDir: dir, include: ['file', 'attachment'], objects: ['Case'], concurrency: 1, resume: false });
  assert.ok(org.queries.some((q) => q.includes('LinkedEntityId IN (SELECT Id FROM Case)')));
  assert.ok(org.queries.some((q) => q.includes("Parent.Type IN ('Case')")));
  const manifest = await readManifest(dir);
  const contract = manifest.find((r) => r.kind === 'file')!;
  assert.equal(contract.parentObject, 'Case', 'Folder follows the requested object');
  assert.equal(manifest.filter((r) => r.kind === 'file').length, 1);
});

test('export marks checksum mismatches and download errors as failed, and resume retries only those', async () => {
  const org = new FakeOrg();
  org.versions[1].Checksum = 'not-the-real-md5';
  org.failDownloads.add('00P000000000001AAA');
  const dir = await tempDir();

  const first = await exportFiles(org, { outputDir: dir, include: ['file', 'attachment'], objects: [], concurrency: 2, resume: false });
  assert.equal(first.failed, 2);
  const failedRow = (await readManifest(dir)).find((r) => r.sourceId === '068000000000002AAA')!;
  assert.match(failedRow.error, /Checksum mismatch/);
  await assert.rejects(stat(path.join(dir, ...failedRow.localPath.split('/'))), 'Bad file is removed');

  org.versions[1].Checksum = md5(PNG);
  org.failDownloads.clear();
  const downloadsBefore = org.queries.length;
  const second = await exportFiles(org, { outputDir: dir, include: ['file', 'attachment'], objects: [], concurrency: 2, resume: true });
  assert.equal(second.failed, 0);
  assert.equal(second.resumed, 1, 'The contract was already exported');
  assert.equal(second.exported.file + second.exported.attachment, 3);
  assert.ok(org.queries.length > downloadsBefore);
});

test('export --since adds a date filter', async () => {
  const org = new FakeOrg();
  const dir = await tempDir();
  const summary = await exportFiles(org, { outputDir: dir, include: ['file'], objects: [], since: '2024-01-01', concurrency: 1, resume: false });
  assert.equal(summary.exported.file, 1);
  assert.ok(org.queries.some((q) => q.includes('LastModifiedDate >= 2024-01-01T00:00:00Z')));
});

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

async function exportThenMap(org: FakeOrg, mapAll = true): Promise<{ dir: string; map: string }> {
  const dir = await tempDir();
  await exportFiles(org, { outputDir: dir, include: ['file', 'attachment', 'note'], objects: [], concurrency: 2, resume: false });
  const map = path.join(dir, 'idmap.csv');
  const lines = [`${ACC1},001NEW000000001AAA`, `${CASE1},500NEW000000001AAA`];
  if (mapAll) lines.push(`${ACC2},001NEW000000002AAA`);
  await writeFile(map, lines.join('\n'));
  return { dir, map };
}

test('import dry run changes nothing and reports what would happen', async () => {
  const org = new FakeOrg();
  const { dir, map } = await exportThenMap(org, false);
  const summary = await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 2, dryRun: true, keepAuditDates: false, resume: false });
  assert.equal(org.uploads.length, 0);
  assert.equal(org.inserts.length, 0);
  assert.equal(summary.wouldImport, 3);
  assert.equal(summary.skipped, 1, 'The photo on an unmapped account is skipped');
});

test('import uploads files, re-creates every record link and keeps sharing settings', async () => {
  const org = new FakeOrg();
  const { dir, map } = await exportThenMap(org);
  const summary = await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 1, dryRun: false, keepAuditDates: true, resume: false });

  assert.equal(summary.imported, 4);
  assert.equal(summary.failed, 0);

  const contract = org.uploads.find((u) => u.fields.Title === 'Signed: Contract')!;
  assert.equal(contract.fields.FirstPublishLocationId, '001NEW000000001AAA', 'Published to the primary record');
  assert.equal(contract.fields.CreatedDate, '2023-03-01T10:00:00.000+0000');
  assert.equal(contract.bytes.toString(), PDF.toString());

  const linkInsert = org.inserts.find((i) => i.sobject === 'ContentDocumentLink')!;
  assert.deepEqual(linkInsert.records, [
    { ContentDocumentId: linkInsert.records[0].ContentDocumentId, LinkedEntityId: '500NEW000000001AAA', ShareType: 'C', Visibility: 'InternalUsers' },
  ]);

  const attachment = org.uploads.find((u) => u.fields.PathOnClient === 'old-email.eml')!;
  assert.equal(attachment.fields.FirstPublishLocationId, '500NEW000000001AAA', 'Attachments become Files on the new Case');

  const noteInsert = org.inserts.find((i) => i.sobject === 'Note')!;
  assert.equal(noteInsert.records[0].ParentId, '001NEW000000001AAA');
  assert.equal(noteInsert.records[0].IsPrivate, true);

  const fileMap = parseCsvObjects(await readFile(path.join(dir, 'file-id-map.csv'), 'utf8'));
  assert.equal(fileMap.length, 3);
});

test('import flags checksum mismatches and resume retries only failures', async () => {
  const org = new FakeOrg();
  const { dir, map } = await exportThenMap(org);
  org.badChecksum.add('Site photo');
  const first = await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 1, dryRun: false, keepAuditDates: false, resume: false });
  assert.equal(first.failed, 1);
  const results = parseCsvObjects(await readFile(first.resultsPath, 'utf8'));
  assert.match(results.find((r) => r.fileName === 'Site photo.png')!.message, /Checksum mismatch/);

  org.badChecksum.clear();
  const uploadsBefore = org.uploads.length;
  const second = await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 1, dryRun: false, keepAuditDates: false, resume: true });
  assert.equal(second.resumed, 3);
  assert.equal(second.imported, 4);
  assert.equal(org.uploads.length - uploadsBefore, 1, 'Only the failed file is uploaded again');
});

test('import refuses an empty Id map', async () => {
  const org = new FakeOrg();
  const { dir } = await exportThenMap(org);
  const empty = path.join(dir, 'empty.csv');
  await writeFile(empty, 'oldId,newId\n');
  await assert.rejects(importFiles(org, { inputDir: dir, idMapFiles: [empty], concurrency: 1, dryRun: true, keepAuditDates: false, resume: false }), /Id map is empty/);
});

// ---------------------------------------------------------------------------
// Version history
// ---------------------------------------------------------------------------

test('export without --all-versions keeps only the current version', async () => {
  const org = new FakeOrg();
  org.addContractHistory();
  const dir = await tempDir();
  const summary = await exportFiles(org, { outputDir: dir, include: ['file'], objects: [], concurrency: 2, resume: false });
  assert.equal(summary.exported.file, 2);
  const contract = (await readManifest(dir)).find((r) => r.contentDocumentId === '069000000000001AAA')!;
  assert.equal(contract.versionNumber, '2');
  assert.equal(contract.reasonForChange, 'Signed copy');
});

test('export --all-versions saves every version with its number and reason', async () => {
  const org = new FakeOrg();
  org.addContractHistory();
  const dir = await tempDir();
  const summary = await exportFiles(org, { outputDir: dir, include: ['file'], objects: [], concurrency: 2, resume: false, allVersions: true });
  assert.equal(summary.exported.file, 3);
  assert.ok(org.queries.some((q) => q.includes('ORDER BY ContentDocumentId, VersionNumber')));

  const versions = (await readManifest(dir)).filter((r) => r.contentDocumentId === '069000000000001AAA');
  const v1 = versions.find((r) => r.versionNumber === '1')!;
  const v2 = versions.find((r) => r.versionNumber === '2')!;
  assert.equal(v1.isLatest, 'false');
  assert.equal(v2.isLatest, 'true');
  assert.ok(v1.localPath.endsWith('__069000000000001AAA__v1.pdf'));
  assert.ok(v2.localPath.endsWith('__069000000000001AAA__v2.pdf'));
  assert.equal((await readFile(path.join(dir, ...v1.localPath.split('/')))).toString(), PDF_V1.toString());
  assert.equal((await readFile(path.join(dir, ...v2.localPath.split('/')))).toString(), PDF.toString());
});

test('import rebuilds version history in order on one document', async () => {
  const org = new FakeOrg();
  org.addContractHistory();
  const dir = await tempDir();
  await exportFiles(org, { outputDir: dir, include: ['file'], objects: [], concurrency: 2, resume: false, allVersions: true });
  const map = path.join(dir, 'idmap.csv');
  await writeFile(map, [`${ACC1},001NEW000000001AAA`, `${CASE1},500NEW000000001AAA`, `${ACC2},001NEW000000002AAA`].join('\n'));

  const summary = await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 3, dryRun: false, keepAuditDates: true, resume: false });
  assert.equal(summary.imported, 3);

  const contractUploads = org.uploads.filter((u) => u.fields.Title === 'Signed: Contract');
  assert.equal(contractUploads.length, 2);
  const [first, second] = contractUploads;
  assert.equal(first.bytes.toString(), PDF_V1.toString(), 'Oldest version goes first');
  assert.equal(first.fields.FirstPublishLocationId, '001NEW000000001AAA');
  assert.equal(first.fields.ContentDocumentId, undefined);
  assert.equal(second.bytes.toString(), PDF.toString());
  assert.equal(second.fields.FirstPublishLocationId, undefined, 'Later versions join the same document');
  assert.ok(String(second.fields.ContentDocumentId).startsWith('069NEW'));
  assert.equal(second.fields.ReasonForChange, 'Signed copy');
  assert.equal(second.fields.CreatedDate, '2023-03-01T10:00:00.000+0000');

  const linkInserts = org.inserts.filter((i) => i.sobject === 'ContentDocumentLink');
  assert.equal(linkInserts.length, 1, 'Extra links are created once per document, not per version');
});

test('import resumes in the middle of a version history', async () => {
  const org = new FakeOrg();
  org.addContractHistory();
  const dir = await tempDir();
  await exportFiles(org, { outputDir: dir, include: ['file'], objects: [], concurrency: 1, resume: false, allVersions: true });
  const map = path.join(dir, 'idmap.csv');
  await writeFile(map, [`${ACC1},001NEW000000001AAA`, `${ACC2},001NEW000000002AAA`].join('\n'));

  org.badChecksum.add('Signed copy');
  const first = await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 1, dryRun: false, keepAuditDates: false, resume: false });
  assert.equal(first.failed, 1);
  assert.equal(first.imported, 2);
  const firstDocId = org.uploads.find((u) => u.fields.FirstPublishLocationId === '001NEW000000001AAA')!;
  assert.ok(firstDocId);

  org.badChecksum.clear();
  const before = org.uploads.length;
  const second = await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 1, dryRun: false, keepAuditDates: false, resume: true });
  assert.equal(second.imported, 3);
  assert.equal(org.uploads.length - before, 1, 'Only the failed version is uploaded again');
  const retried = org.uploads[org.uploads.length - 1];
  assert.equal(retried.fields.ReasonForChange, 'Signed copy');
  assert.ok(String(retried.fields.ContentDocumentId).startsWith('069NEW'), 'It is added to the document created in the first run');
});

test('buildUnits orders versions numerically and keeps other items separate', () => {
  const row = (sourceId: string, kind: ManifestRow['kind'], doc: string, version: string): ManifestRow => ({
    kind, sourceId, contentDocumentId: doc, versionNumber: version, reasonForChange: '', isLatest: false, title: '', fileName: '',
    sizeBytes: 0, md5: '', localPath: '', parentId: '', parentObject: '', createdDate: '', lastModifiedDate: '', isPrivate: false,
    status: 'exported', error: '',
  });
  const units = buildUnits([row('a', 'file', 'D1', '10'), row('b', 'file', 'D1', '2'), row('n', 'note', '', ''), row('c', 'file', 'D1', '1')]);
  assert.equal(units.length, 2);
  assert.deepEqual(units[0].map((r) => r.versionNumber), ['1', '2', '10']);
  assert.equal(units[1][0].kind, 'note');
});

// ---------------------------------------------------------------------------
// Every Classic and Lightning type
// ---------------------------------------------------------------------------

test('export covers Lightning Files, Enhanced Notes, Attachments, Notes and classic Documents', async () => {
  const org = new FakeOrg();
  org.versions.push({ ...org.versions[1], Id: '068000000000009AAA', ContentDocumentId: '069000000000009AAA', Title: 'Call recap', PathOnClient: 'Call recap.snote', FileExtension: 'snote', ContentSize: 4, Checksum: md5('<p/>') });
  org.links.push({ ContentDocumentId: '069000000000009AAA', LinkedEntityId: CASE1, ShareType: 'V', Visibility: 'AllUsers' });
  org.content.set('068000000000009AAA', Buffer.from('<p/>'));
  const dir = await tempDir();
  const summary = await exportFiles(org, { outputDir: dir, include: ['file', 'attachment', 'note', 'document'], objects: [], concurrency: 2, resume: false });

  assert.deepEqual(summary.exported, { file: 3, attachment: 1, note: 1, document: 1 });
  assert.equal(summary.enhancedNotes, 1);
  assert.deepEqual(summary.byObject, { Account: 3, Case: 2, 'Document (classic)': 1 });
  assert.ok(org.queries.some((q) => q.includes('FROM Document WHERE Url = null')), 'Link-type documents are skipped');

  const doc = (await readManifest(dir)).find((r) => r.kind === 'document')!;
  assert.equal(doc.localPath, 'documents/Marketing/00l000000000001AAA/Brand Guidelines__015000000000001AAA.pdf');
  assert.equal(doc.fileName, 'Brand Guidelines.pdf');
  assert.equal((await readFile(path.join(dir, ...doc.localPath.split('/')))).toString(), PDF.toString());
});

test('import turns classic Documents into Files, in a mapped Library or the running user\'s Files', async () => {
  const org = new FakeOrg();
  const dir = await tempDir();
  await exportFiles(org, { outputDir: dir, include: ['document'], objects: [], concurrency: 1, resume: false });
  const map = path.join(dir, 'idmap.csv');
  await writeFile(map, `${ACC1},001NEW000000001AAA\n`);

  const dry = await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 1, dryRun: true, keepAuditDates: false, resume: false });
  assert.equal(dry.wouldImport, 1, 'An unmapped folder is not a reason to skip');

  await importFiles(org, { inputDir: dir, idMapFiles: [map], concurrency: 1, dryRun: false, keepAuditDates: false, resume: false });
  assert.equal(org.uploads[0].fields.FirstPublishLocationId, undefined);
  assert.equal(org.uploads[0].fields.PathOnClient, 'Brand Guidelines.pdf');

  const org2 = new FakeOrg();
  const dir2 = await tempDir();
  await exportFiles(org2, { outputDir: dir2, include: ['document'], objects: [], concurrency: 1, resume: false });
  const map2 = path.join(dir2, 'idmap.csv');
  await writeFile(map2, '00l000000000001AAA,058NEW000000001AAA\n');
  await importFiles(org2, { inputDir: dir2, idMapFiles: [map2], concurrency: 1, dryRun: false, keepAuditDates: false, resume: false });
  assert.equal(org2.uploads[0].fields.FirstPublishLocationId, '058NEW000000001AAA', 'Mapped folder goes to its Library');
});
