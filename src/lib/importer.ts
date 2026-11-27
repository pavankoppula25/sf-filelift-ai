import { readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { OrgClient } from './client.js';
import { parseCsvObjects, toCsv } from './csv.js';
import { id15, toLocal } from './paths.js';
import { runPool } from './pool.js';
import { ProgressLog } from './progress.js';
import { Kind, LinkRow, ManifestRow } from './types.js';

export interface ImportOptions {
  inputDir: string;
  /** CSV files mapping source record Ids to target record Ids. */
  idMapFiles: string[];
  concurrency: number;
  dryRun: boolean;
  /** Keep original CreatedDate/LastModifiedDate (needs "Set Audit Fields upon Record Creation"). */
  keepAuditDates: boolean;
  resume: boolean;
  onProgress?: (done: number, total: number, result: ImportResult) => void;
}

export interface ImportResult {
  sourceId: string;
  kind: Kind;
  fileName: string;
  versionNumber: string;
  status: 'imported' | 'skipped' | 'failed' | 'would-import';
  newId: string;
  newContentDocumentId: string;
  newParentId: string;
  extraLinks: number;
  message: string;
}

export interface ImportSummary {
  imported: number;
  wouldImport: number;
  skipped: number;
  failed: number;
  resumed: number;
  resultsPath: string;
}

const RESULT_COLUMNS: Array<keyof ImportResult> = [
  'kind',
  'sourceId',
  'fileName',
  'versionNumber',
  'status',
  'newId',
  'newContentDocumentId',
  'newParentId',
  'extraLinks',
  'message',
];

interface Target {
  newId: string;
  shareType: string;
  visibility: string;
}

/** Source-to-target Id map that matches both 15- and 18-character Ids. */
export class IdMap {
  private readonly map = new Map<string, string>();

  public static async load(files: string[]): Promise<IdMap> {
    const idMap = new IdMap();
    for (const file of files) {
      for (const [from, to] of readIdPairs(await readFile(file, 'utf8'))) idMap.add(from, to);
    }
    return idMap;
  }

  public add(from: string, to: string): void {
    if (!from || !to) return;
    this.map.set(id15(from), to.trim());
  }

  public get(id: string): string | undefined {
    return this.map.get(id15(id));
  }

  public get size(): number {
    return this.map.size;
  }
}

/** Reads the first two columns of an Id map, with or without a header row. */
function readIdPairs(text: string): Array<[string, string]> {
  const isId = (v: string | undefined): boolean => /^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/.test(v ?? '');
  const pairs: Array<[string, string]> = [];
  for (const line of text.split(/\r?\n/)) {
    const [a, b] = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (isId(a) && isId(b)) pairs.push([a, b]);
  }
  return pairs;
}

export async function readExport(inputDir: string): Promise<{ manifest: ManifestRow[]; links: LinkRow[] }> {
  const manifestRaw = parseCsvObjects(await readFile(path.join(inputDir, 'manifest.csv'), 'utf8'));
  const manifest = manifestRaw.map(
    (r): ManifestRow => ({
      kind: r.kind as Kind,
      sourceId: r.sourceId,
      contentDocumentId: r.contentDocumentId,
      versionNumber: r.versionNumber ?? '',
      reasonForChange: r.reasonForChange ?? '',
      isLatest: r.isLatest !== 'false',
      title: r.title,
      fileName: r.fileName,
      sizeBytes: Number(r.sizeBytes) || 0,
      md5: r.md5,
      localPath: r.localPath,
      parentId: r.parentId,
      parentObject: r.parentObject,
      createdDate: r.createdDate,
      lastModifiedDate: r.lastModifiedDate,
      isPrivate: r.isPrivate === 'true',
      status: r.status as ManifestRow['status'],
      error: r.error,
    })
  );
  let links: LinkRow[] = [];
  try {
    links = parseCsvObjects(await readFile(path.join(inputDir, 'links.csv'), 'utf8')) as unknown as LinkRow[];
  } catch {
    links = [];
  }
  return { manifest, links };
}

/**
 * Groups the manifest into units that must be imported in order: all versions of one
 * document (oldest first), or a single attachment or note.
 */
export function buildUnits(manifest: ManifestRow[]): ManifestRow[][] {
  const units: ManifestRow[][] = [];
  const byDoc = new Map<string, ManifestRow[]>();
  for (const row of manifest) {
    if (row.status !== 'exported') continue;
    if (row.kind === 'file' && row.contentDocumentId) {
      let group = byDoc.get(row.contentDocumentId);
      if (!group) {
        group = [];
        byDoc.set(row.contentDocumentId, group);
        units.push(group);
      }
      group.push(row);
    } else {
      units.push([row]);
    }
  }
  for (const group of byDoc.values()) {
    group.sort((a, b) => (Number(a.versionNumber) || 0) - (Number(b.versionNumber) || 0));
  }
  return units;
}

export async function importFiles(client: OrgClient, options: ImportOptions): Promise<ImportSummary> {
  const { manifest, links } = await readExport(options.inputDir);
  const idMap = await IdMap.load(options.idMapFiles);
  if (idMap.size === 0) {
    throw new Error('The Id map is empty. It needs rows of "source record Id,target record Id".');
  }

  const linksByDoc = new Map<string, LinkRow[]>();
  for (const l of links) {
    const list = linksByDoc.get(l.contentDocumentId) ?? [];
    list.push(l);
    linksByDoc.set(l.contentDocumentId, list);
  }

  const progress = await ProgressLog.open<ImportResult>(
    path.join(options.inputDir, '.filelift', options.dryRun ? 'dry-run-progress.jsonl' : 'import-progress.jsonl'),
    options.resume && !options.dryRun
  );

  const units = buildUnits(manifest);
  const total = units.reduce((n, u) => n + u.length, 0);
  let resumed = 0;
  let finished = 0;
  const report = async (result: ImportResult): Promise<void> => {
    await progress.record(result);
    finished++;
    options.onProgress?.(finished, total, result);
  };

  await runPool(units, options.concurrency, async (unit) => {
    const targets = resolveTargets(unit[0], linksByDoc.get(unit[0].contentDocumentId) ?? [], idMap);
    let newDocumentId = '';
    let earlierFailed = false;

    for (const [index, row] of unit.entries()) {
      const done = progress.get(row.sourceId);
      if (done?.status === 'imported') {
        resumed++;
        finished++;
        newDocumentId = newDocumentId || done.newContentDocumentId;
        continue;
      }
      const result = newResult(row);
      if (targets.length === 0 && row.kind !== 'document') {
        result.message = `No target record in the Id map for ${row.parentObject} ${row.parentId}`;
      } else if (earlierFailed) {
        result.status = 'failed';
        result.message = 'Not imported because an earlier version of this file failed. Fix it and run again with --resume.';
      } else if (options.dryRun) {
        result.status = 'would-import';
        result.newParentId = targets[0]?.newId ?? '';
        result.extraLinks = row.kind === 'file' && index === 0 ? targets.length - 1 : 0;
        result.message = targets.length ? `Would link to ${targets.length} record(s)` : 'Would import into the running user\'s Files (folder not in the Id map)';
      } else {
        await importRow(client, options, row, targets, newDocumentId, result);
        if (result.status === 'imported') {
          newDocumentId = result.newContentDocumentId;
        } else {
          earlierFailed = true;
        }
      }
      await report(result);
    }
  });

  const included = new Set(manifest.filter((r) => r.status === 'exported').map((r) => r.sourceId));
  const results = progress.all().filter((r) => included.has(r.sourceId));
  const resultsPath = path.join(options.inputDir, options.dryRun ? 'dry-run-results.csv' : 'import-results.csv');
  await writeFile(resultsPath, toCsv(results, RESULT_COLUMNS), 'utf8');

  if (!options.dryRun) {
    const docMap = results
      .filter((r) => r.status === 'imported' && r.newContentDocumentId)
      .map((r) => ({ sourceId: r.sourceId, versionNumber: r.versionNumber, newContentVersionId: r.newId, newContentDocumentId: r.newContentDocumentId }));
    await writeFile(
      path.join(options.inputDir, 'file-id-map.csv'),
      toCsv(docMap, ['sourceId', 'versionNumber', 'newContentVersionId', 'newContentDocumentId']),
      'utf8'
    );
  }

  const count = (s: ImportResult['status']): number => results.filter((r) => r.status === s).length;
  return {
    imported: count('imported'),
    wouldImport: count('would-import'),
    skipped: count('skipped'),
    failed: count('failed'),
    resumed,
    resultsPath,
  };
}

function newResult(row: ManifestRow): ImportResult {
  return {
    sourceId: row.sourceId,
    kind: row.kind,
    fileName: row.fileName,
    versionNumber: row.versionNumber,
    status: 'skipped',
    newId: '',
    newContentDocumentId: '',
    newParentId: '',
    extraLinks: 0,
    message: '',
  };
}

/**
 * The records an item should be linked to in the target org, main record first.
 * File owners are linked automatically, so user links are not carried over.
 */
function resolveTargets(row: ManifestRow, docLinks: LinkRow[], idMap: IdMap): Target[] {
  const targets: Target[] = [];
  if (row.kind === 'file') {
    const ordered = [...docLinks].sort((a, b) => (a.linkedEntityId === row.parentId ? -1 : b.linkedEntityId === row.parentId ? 1 : 0));
    for (const l of ordered) {
      if (l.linkedObject === 'User') continue;
      const newId = idMap.get(l.linkedEntityId);
      if (newId && !targets.some((t) => t.newId === newId)) targets.push({ newId, shareType: l.shareType, visibility: l.visibility });
    }
  }
  if (targets.length === 0 && row.parentId) {
    const newId = idMap.get(row.parentId);
    if (newId) targets.push({ newId, shareType: 'V', visibility: 'AllUsers' });
  }
  return targets;
}

/**
 * Imports one row. The first version of a file creates the document on its main record
 * and recreates its other links; later versions are added to that same document.
 */
async function importRow(
  client: OrgClient,
  options: ImportOptions,
  row: ManifestRow,
  targets: Target[],
  existingDocumentId: string,
  result: ImportResult
): Promise<void> {
  result.newParentId = targets[0]?.newId ?? '';
  const localFile = toLocal(options.inputDir, row.localPath);
  try {
    if (row.kind === 'note') {
      const body = await readFile(localFile, 'utf8');
      const [saved] = await client.insert('Note', [{ ParentId: targets[0].newId, Title: row.title.slice(0, 80), Body: body, IsPrivate: row.isPrivate }]);
      if (!saved?.success || !saved.id) throw new Error(saved?.error ?? 'Note insert failed');
      result.newId = saved.id;
      result.status = 'imported';
      return;
    }

    // Files, attachments and classic Documents all become Salesforce Files in the target org.
    // A classic Document whose folder is mapped (for example to a Library Id) is published there;
    // otherwise it lands in the running user's Files.
    const fields: Record<string, unknown> = { Title: row.title, PathOnClient: row.fileName };
    if (existingDocumentId) {
      fields.ContentDocumentId = existingDocumentId;
    } else if (targets[0]) {
      fields.FirstPublishLocationId = targets[0].newId;
    } else {
      result.message = "Imported into the running user's Files (folder not in the Id map)";
    }
    if (row.reasonForChange) fields.ReasonForChange = row.reasonForChange.slice(0, 1000);
    if (options.keepAuditDates) {
      if (row.createdDate) fields.CreatedDate = row.createdDate;
      if (row.lastModifiedDate) fields.LastModifiedDate = row.lastModifiedDate;
    }
    result.newId = await client.uploadContentVersion(fields, localFile, row.fileName);

    const [created] = await client.query<{ ContentDocumentId: string; Checksum: string | null }>(
      `SELECT ContentDocumentId, Checksum FROM ContentVersion WHERE Id = '${result.newId.replace(/[^A-Za-z0-9]/g, '')}'`
    );
    result.newContentDocumentId = created?.ContentDocumentId ?? existingDocumentId;
    if (created?.Checksum && row.md5 && created.Checksum.toLowerCase() !== row.md5.toLowerCase()) {
      throw new Error(`Checksum mismatch after upload: expected ${row.md5}, Salesforce has ${created.Checksum}`);
    }

    // Links belong to the document, so they are created once, with its first version.
    if (!existingDocumentId && targets.length > 1) {
      const extra = targets.slice(1).map((t) => ({
        ContentDocumentId: result.newContentDocumentId,
        LinkedEntityId: t.newId,
        ShareType: t.shareType || 'V',
        Visibility: t.visibility || 'AllUsers',
      }));
      const saved = await client.insert('ContentDocumentLink', extra);
      const failures = saved.filter((s) => !s.success);
      result.extraLinks = saved.length - failures.length;
      if (failures.length) result.message = `${failures.length} extra link(s) failed: ${failures.map((f) => f.error).join('; ')}`.slice(0, 500);
    }
    result.status = 'imported';
  } catch (err) {
    result.status = 'failed';
    result.message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  }
}
