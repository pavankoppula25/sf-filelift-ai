import { mkdir, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { OrgClient } from './client.js';
import { toCsv } from './csv.js';
import { md5OfText, relativePath, splitExtension, toLocal } from './paths.js';
import { chunk, runPool } from './pool.js';
import { ProgressLog } from './progress.js';
import { Kind, LINK_COLUMNS, LinkRow, MANIFEST_COLUMNS, ManifestRow } from './types.js';

export interface ExportOptions {
  outputDir: string;
  include: Kind[];
  /** Limit to items linked to these objects. Empty means every object. */
  objects: string[];
  /** Only items modified on or after this date (YYYY-MM-DD). */
  since?: string;
  /** Skip files larger than this. Applies to the current version of each file. */
  maxSizeBytes?: number;
  /** Export every version of each file, not only the current one. */
  allVersions?: boolean;
  concurrency: number;
  resume: boolean;
  onProgress?: (done: number, total: number, row: ManifestRow) => void;
}

export interface ExportSummary {
  exported: Record<Kind, number>;
  /** Lightning Enhanced Notes, counted inside exported.file. */
  enhancedNotes: number;
  /** Exported items per Salesforce object they belong to, for checking nothing was missed. */
  byObject: Record<string, number>;
  failed: number;
  resumed: number;
  bytes: number;
  links: number;
  manifestPath: string;
}

interface VersionRow extends Record<string, unknown> {
  Id: string;
  ContentDocumentId: string;
  Title: string;
  PathOnClient: string | null;
  FileExtension: string | null;
  ContentSize: number;
  Checksum: string | null;
  CreatedDate: string;
  LastModifiedDate: string;
  VersionNumber?: string | null;
  ReasonForChange?: string | null;
  IsLatest?: boolean;
}

interface LinkRecord extends Record<string, unknown> {
  ContentDocumentId: string;
  LinkedEntityId: string;
  ShareType: string;
  Visibility: string;
}

interface AttachmentRow extends Record<string, unknown> {
  Id: string;
  ParentId: string;
  Name: string;
  BodyLength: number;
  IsPrivate: boolean;
  CreatedDate: string;
  LastModifiedDate: string;
}

interface DocumentRow extends Record<string, unknown> {
  Id: string;
  Name: string;
  Type: string | null;
  BodyLength: number;
  FolderId: string;
  Folder?: { Name?: string } | null;
  CreatedDate: string;
  LastModifiedDate: string;
}

interface NoteRow extends Record<string, unknown> {
  Id: string;
  ParentId: string;
  Title: string;
  Body: string | null;
  IsPrivate: boolean;
  CreatedDate: string;
  LastModifiedDate: string;
}

/** A unit of work: everything needed to fetch one item and describe it in the manifest. */
interface WorkItem {
  row: ManifestRow;
  /** API path of the binary field, or null for notes. */
  apiPath: string | null;
  noteBody?: string;
  expectedMd5?: string;
  expectedBytes?: number;
}

const ID_CHUNK = 200;
/** Objects a file is usually shared with that are not business records. */
const NON_RECORD_OBJECTS = new Set(['User', 'ContentWorkspace', 'CollaborationGroup', 'Organization']);

export function assertObjectName(name: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`"${name}" is not a valid object API name.`);
  }
  return name;
}

export function sinceLiteral(since: string | undefined): string | undefined {
  if (!since) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error('--since must be a date like 2024-01-31.');
  return `${since}T00:00:00Z`;
}

function quoteIds(ids: string[]): string {
  return ids.map((id) => `'${id.replace(/[^A-Za-z0-9]/g, '')}'`).join(',');
}

export async function exportFiles(client: OrgClient, options: ExportOptions): Promise<ExportSummary> {
  const objects = options.objects.map(assertObjectName);
  const since = sinceLiteral(options.since);
  const prefixes = await client.keyPrefixes();
  const objectOf = (id: string): string => prefixes.get((id ?? '').slice(0, 3)) ?? 'Unknown';
  const wanted = new Set(objects.map((o) => o.toLowerCase()));

  const items: WorkItem[] = [];
  const links: LinkRow[] = [];

  if (options.include.includes('file')) {
    const { versions, linkRows } = await collectFiles(client, objects, since, options.maxSizeBytes, options.allVersions === true, objectOf);
    links.push(...linkRows);
    const linksByDoc = new Map<string, LinkRow[]>();
    for (const l of linkRows) {
      const list = linksByDoc.get(l.contentDocumentId) ?? [];
      list.push(l);
      linksByDoc.set(l.contentDocumentId, list);
    }
    for (const v of versions) {
      const docLinks = linksByDoc.get(v.ContentDocumentId) ?? [];
      const primary =
        docLinks.find((l) => wanted.has(l.linkedObject.toLowerCase())) ??
        docLinks.find((l) => !NON_RECORD_OBJECTS.has(l.linkedObject)) ??
        docLinks[0];
      const fromPath = splitExtension(v.PathOnClient ?? '').ext;
      const ext = v.FileExtension ?? fromPath;
      const fileName = ext ? `${v.Title}.${ext}` : v.Title;
      // With every version exported, each one needs its own file name.
      const nameId = options.allVersions ? `${v.ContentDocumentId}__v${v.VersionNumber ?? '1'}` : v.ContentDocumentId;
      items.push({
        apiPath: `sobjects/ContentVersion/${v.Id}/VersionData`,
        expectedMd5: v.Checksum ?? undefined,
        expectedBytes: v.ContentSize,
        row: baseRow('file', v.Id, v.Title, fileName, primary?.linkedEntityId ?? '', primary?.linkedObject ?? 'Unlinked', v.CreatedDate, v.LastModifiedDate, false, {
          contentDocumentId: v.ContentDocumentId,
          versionNumber: v.VersionNumber ?? '',
          reasonForChange: v.ReasonForChange ?? '',
          isLatest: v.IsLatest !== false,
          localPath: relativePath('file', primary?.linkedObject ?? 'Unlinked', primary?.linkedEntityId ?? '', v.Title, nameId, ext),
        }),
      });
    }
  }

  if (options.include.includes('attachment')) {
    const filters: string[] = [];
    if (objects.length) filters.push(`Parent.Type IN (${objects.map((o) => `'${o}'`).join(',')})`);
    if (since) filters.push(`LastModifiedDate >= ${since}`);
    if (options.maxSizeBytes) filters.push(`BodyLength <= ${Math.floor(options.maxSizeBytes)}`);
    const rows = await client.query<AttachmentRow>(
      'SELECT Id, ParentId, Name, BodyLength, IsPrivate, CreatedDate, LastModifiedDate FROM Attachment' +
        (filters.length ? ` WHERE ${filters.join(' AND ')}` : '')
    );
    for (const a of rows) {
      const { base, ext } = splitExtension(a.Name);
      const parentObject = objectOf(a.ParentId);
      items.push({
        apiPath: `sobjects/Attachment/${a.Id}/Body`,
        expectedBytes: a.BodyLength,
        row: baseRow('attachment', a.Id, base, a.Name, a.ParentId, parentObject, a.CreatedDate, a.LastModifiedDate, a.IsPrivate, {
          localPath: relativePath('attachment', parentObject, a.ParentId, base, a.Id, ext),
        }),
      });
    }
  }

  if (options.include.includes('note')) {
    const filters: string[] = [];
    if (objects.length) filters.push(`Parent.Type IN (${objects.map((o) => `'${o}'`).join(',')})`);
    if (since) filters.push(`LastModifiedDate >= ${since}`);
    const rows = await client.query<NoteRow>(
      'SELECT Id, ParentId, Title, Body, IsPrivate, CreatedDate, LastModifiedDate FROM Note' + (filters.length ? ` WHERE ${filters.join(' AND ')}` : '')
    );
    for (const n of rows) {
      const parentObject = objectOf(n.ParentId);
      items.push({
        apiPath: null,
        noteBody: n.Body ?? '',
        row: baseRow('note', n.Id, n.Title, `${n.Title}.txt`, n.ParentId, parentObject, n.CreatedDate, n.LastModifiedDate, n.IsPrivate, {
          localPath: relativePath('note', parentObject, n.ParentId, n.Title, n.Id, 'txt'),
        }),
      });
    }
  }

  if (options.include.includes('document')) {
    // Classic Documents live in folders, not on records. Link-type documents (a URL, no file) are skipped.
    const filters = ['Url = null'];
    if (since) filters.push(`LastModifiedDate >= ${since}`);
    if (options.maxSizeBytes) filters.push(`BodyLength <= ${Math.floor(options.maxSizeBytes)}`);
    const rows = await client.query<DocumentRow>(
      `SELECT Id, Name, Type, BodyLength, FolderId, Folder.Name, CreatedDate, LastModifiedDate FROM Document WHERE ${filters.join(' AND ')}`
    );
    for (const d of rows) {
      const ext = (d.Type ?? '').toLowerCase();
      const folderName = d.Folder?.Name ?? (d.FolderId?.startsWith('005') ? 'Personal' : 'Folder');
      items.push({
        apiPath: `sobjects/Document/${d.Id}/Body`,
        expectedBytes: d.BodyLength,
        row: baseRow('document', d.Id, d.Name, ext ? `${d.Name}.${ext}` : d.Name, d.FolderId, 'Folder', d.CreatedDate, d.LastModifiedDate, false, {
          localPath: relativePath('document', folderName, d.FolderId, d.Name, d.Id, ext),
        }),
      });
    }
  }

  await mkdir(options.outputDir, { recursive: true });
  const progress = await ProgressLog.open<ManifestRow>(path.join(options.outputDir, '.filelift', 'export-progress.jsonl'), options.resume);

  let resumed = 0;
  const todo = items.filter((item) => {
    const done = progress.get(item.row.sourceId);
    if (done?.status === 'exported') {
      resumed++;
      return false;
    }
    return true;
  });

  let finished = resumed;
  await runPool(todo, options.concurrency, async (item) => {
    const row = await fetchItem(client, options.outputDir, item);
    await progress.record(row);
    finished++;
    options.onProgress?.(finished, items.length, row);
  });

  // Manifest lists every item in this export, including those done in earlier runs.
  const included = new Set(items.map((i) => i.row.sourceId));
  const rows = progress.all().filter((r) => included.has(r.sourceId));
  const manifestPath = path.join(options.outputDir, 'manifest.csv');
  await writeFile(manifestPath, toCsv(rows, MANIFEST_COLUMNS), 'utf8');
  await writeFile(path.join(options.outputDir, 'links.csv'), toCsv(links, LINK_COLUMNS), 'utf8');

  const exported: Record<Kind, number> = { file: 0, attachment: 0, note: 0, document: 0 };
  const byObject: Record<string, number> = {};
  let enhancedNotes = 0;
  let bytes = 0;
  let failed = 0;
  for (const r of rows) {
    if (r.status === 'exported') {
      exported[r.kind]++;
      bytes += r.sizeBytes;
      const object = r.kind === 'document' ? 'Document (classic)' : r.parentObject || 'Unlinked';
      byObject[object] = (byObject[object] ?? 0) + 1;
      if (r.kind === 'file' && /\.snote$/i.test(r.fileName)) enhancedNotes++;
    } else {
      failed++;
    }
  }
  const summary: ExportSummary = { exported, enhancedNotes, byObject, failed, resumed, bytes, links: links.length, manifestPath };
  await writeFile(
    path.join(options.outputDir, 'summary.json'),
    JSON.stringify({ ...summary, finishedAt: new Date().toISOString(), options: { ...options, onProgress: undefined } }, null, 2),
    'utf8'
  );
  return summary;
}

async function collectFiles(
  client: OrgClient,
  objects: string[],
  since: string | undefined,
  maxSizeBytes: number | undefined,
  allVersions: boolean,
  objectOf: (id: string) => string
): Promise<{ versions: VersionRow[]; linkRows: LinkRow[] }> {
  const fields =
    'SELECT Id, ContentDocumentId, Title, PathOnClient, FileExtension, ContentSize, Checksum, CreatedDate, LastModifiedDate, ' +
    'VersionNumber, ReasonForChange, IsLatest FROM ContentVersion';
  const filters = ['IsLatest = true'];
  if (since) filters.push(`LastModifiedDate >= ${since}`);
  if (maxSizeBytes) filters.push(`ContentSize <= ${Math.floor(maxSizeBytes)}`);

  let versions: VersionRow[] = [];
  if (objects.length) {
    // ContentDocumentLink can only be queried with a filter, so find the documents per object first.
    const docIds = new Set<string>();
    for (const object of objects) {
      const found = await client.query<LinkRecord>(
        `SELECT ContentDocumentId FROM ContentDocumentLink WHERE LinkedEntityId IN (SELECT Id FROM ${object})`
      );
      found.forEach((l) => docIds.add(l.ContentDocumentId));
    }
    for (const ids of chunk([...docIds], ID_CHUNK)) {
      versions.push(...(await client.query<VersionRow>(`${fields} WHERE ${filters.join(' AND ')} AND ContentDocumentId IN (${quoteIds(ids)})`)));
    }
  } else {
    versions = await client.query<VersionRow>(`${fields} WHERE ${filters.join(' AND ')}`);
  }

  // The filters above pick documents by their current version; with --all-versions, fetch their whole history.
  if (allVersions && versions.length > 0) {
    const history: VersionRow[] = [];
    for (const ids of chunk([...new Set(versions.map((v) => v.ContentDocumentId))], ID_CHUNK)) {
      history.push(
        ...(await client.query<VersionRow>(`${fields} WHERE ContentDocumentId IN (${quoteIds(ids)}) ORDER BY ContentDocumentId, VersionNumber`))
      );
    }
    versions = history;
  }

  const linkRows: LinkRow[] = [];
  const docIds = [...new Set(versions.map((v) => v.ContentDocumentId))];
  for (const ids of chunk(docIds, ID_CHUNK)) {
    const found = await client.query<LinkRecord>(
      `SELECT ContentDocumentId, LinkedEntityId, ShareType, Visibility FROM ContentDocumentLink WHERE ContentDocumentId IN (${quoteIds(ids)})`
    );
    for (const l of found) {
      linkRows.push({
        contentDocumentId: l.ContentDocumentId,
        linkedEntityId: l.LinkedEntityId,
        linkedObject: objectOf(l.LinkedEntityId),
        shareType: l.ShareType,
        visibility: l.Visibility,
      });
    }
  }
  return { versions, linkRows };
}

function baseRow(
  kind: Kind,
  sourceId: string,
  title: string,
  fileName: string,
  parentId: string,
  parentObject: string,
  createdDate: string,
  lastModifiedDate: string,
  isPrivate: boolean,
  extra: Partial<ManifestRow>
): ManifestRow {
  return {
    kind,
    sourceId,
    contentDocumentId: '',
    versionNumber: '',
    reasonForChange: '',
    isLatest: true,
    title,
    fileName,
    sizeBytes: 0,
    md5: '',
    localPath: '',
    parentId,
    parentObject,
    createdDate,
    lastModifiedDate,
    isPrivate: isPrivate === true,
    status: 'exported',
    error: '',
    ...extra,
  };
}

async function fetchItem(client: OrgClient, outputDir: string, item: WorkItem): Promise<ManifestRow> {
  const row: ManifestRow = { ...item.row };
  const destination = toLocal(outputDir, row.localPath);
  try {
    if (item.apiPath === null) {
      const body = item.noteBody ?? '';
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, body, 'utf8');
      row.sizeBytes = Buffer.byteLength(body, 'utf8');
      row.md5 = md5OfText(body);
      return row;
    }
    const result = await client.download(item.apiPath, destination);
    row.sizeBytes = result.bytes;
    row.md5 = result.md5;
    if (item.expectedMd5 && item.expectedMd5.toLowerCase() !== result.md5) {
      throw new Error(`Checksum mismatch: Salesforce reports ${item.expectedMd5}, downloaded file is ${result.md5}`);
    }
    if (item.expectedBytes !== undefined && item.expectedBytes !== result.bytes) {
      throw new Error(`Size mismatch: Salesforce reports ${item.expectedBytes} bytes, downloaded ${result.bytes}`);
    }
    return row;
  } catch (err) {
    await rm(destination, { force: true });
    return { ...row, status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}
