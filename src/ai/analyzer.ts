import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { toCsv } from '../lib/csv.js';
import { readExport } from '../lib/importer.js';
import { toLocal } from '../lib/paths.js';
import { runPool } from '../lib/pool.js';
import { ProgressLog } from '../lib/progress.js';
import { Kind, LinkRow, ManifestRow } from '../lib/types.js';
import { extractText } from './extract.js';
import { SYSTEM_PROMPT, buildUserPrompt, LlmClient, parseClassification } from './llm.js';
import { describeCounts, detectSensitive, SensitiveLevel } from './sensitive.js';

export interface AnalyzeOptions {
  inputDir: string;
  /** Optional AI model for classification and summaries. Without it, only local analysis runs. */
  llm?: LlmClient;
  /** Most characters of redacted text sent to the AI per document. */
  maxChars: number;
  /** Write rag/corpus.jsonl: redacted text chunks with their Salesforce record links. */
  rag: boolean;
  /** Leave documents with high-sensitivity findings out of the RAG corpus. */
  ragExcludeSensitive: boolean;
  /** Analyze every exported version instead of only the current one. */
  allVersions: boolean;
  concurrency: number;
  /** Optional line shown at the top of the HTML report, such as a sample-data notice. */
  reportNote?: string;
  onProgress?: (done: number, total: number) => void;
}

export interface AnalysisRow {
  sourceId: string;
  kind: Kind;
  fileName: string;
  parentObject: string;
  parentId: string;
  md5: string;
  textStatus: 'extracted' | 'unsupported' | 'empty' | 'error';
  characters: number;
  sensitiveLevel: SensitiveLevel;
  sensitiveFound: string;
  category: string;
  summary: string;
  containsPersonalData: string;
  aiModel: string;
  error: string;
  chunks: number;
}

export interface AnalyzeSummary {
  analyzed: number;
  textExtracted: number;
  unsupported: number;
  sensitiveHigh: number;
  sensitiveMedium: number;
  categories: Record<string, number>;
  ragChunks: number;
  aiModel: string;
  reportPath: string;
  csvPath: string;
}

const COLUMNS: Array<keyof AnalysisRow> = [
  'kind',
  'sourceId',
  'fileName',
  'parentObject',
  'parentId',
  'textStatus',
  'characters',
  'sensitiveLevel',
  'sensitiveFound',
  'category',
  'summary',
  'containsPersonalData',
  'aiModel',
  'error',
];

/** Splits text into chunks of roughly `size` characters on paragraph or sentence boundaries, with overlap. */
export function chunkText(text: string, size = 1200, overlap = 150): string[] {
  const clean = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
  if (!clean) return [];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + size);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const breakAt = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('. '), window.lastIndexOf('\n'));
      if (breakAt > size * 0.5) end = start + breakAt + 1;
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks.filter(Boolean);
}

export async function analyzeExport(options: AnalyzeOptions): Promise<AnalyzeSummary> {
  const { manifest, links } = await readExport(options.inputDir);
  const linksByDoc = new Map<string, LinkRow[]>();
  for (const l of links) linksByDoc.set(l.contentDocumentId, [...(linksByDoc.get(l.contentDocumentId) ?? []), l]);

  const rows = manifest.filter((r) => r.status === 'exported' && (options.allVersions || r.kind !== 'file' || r.isLatest));
  const aiModel = options.llm?.name ?? '';

  // Cache: an unchanged file analyzed with the same model is not sent to the AI again.
  const cache = await ProgressLog.open<AnalysisRow>(path.join(options.inputDir, '.filelift', 'analysis-cache.jsonl'), true);
  const results: AnalysisRow[] = [];
  const corpus: string[] = [];
  let done = 0;

  await runPool(rows, options.concurrency, async (row) => {
    const { result, chunks } = await analyzeOne(row, options, cache.get(row.sourceId), linksByDoc.get(row.contentDocumentId) ?? []);
    results.push(result);
    corpus.push(...chunks);
    await cache.record(result);
    done++;
    options.onProgress?.(done, rows.length);
  });

  results.sort((a, b) => a.fileName.localeCompare(b.fileName));
  const csvPath = path.join(options.inputDir, 'analysis.csv');
  await writeFile(csvPath, toCsv(results, COLUMNS), 'utf8');

  let ragChunks = 0;
  if (options.rag) {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.join(options.inputDir, 'rag'), { recursive: true });
    await writeFile(path.join(options.inputDir, 'rag', 'corpus.jsonl'), corpus.join('\n') + (corpus.length ? '\n' : ''), 'utf8');
    ragChunks = corpus.length;
  }

  const categories: Record<string, number> = {};
  for (const r of results) if (r.category) categories[r.category] = (categories[r.category] ?? 0) + 1;
  const summary: AnalyzeSummary = {
    analyzed: results.length,
    textExtracted: results.filter((r) => r.textStatus === 'extracted').length,
    unsupported: results.filter((r) => r.textStatus === 'unsupported').length,
    sensitiveHigh: results.filter((r) => r.sensitiveLevel === 'high').length,
    sensitiveMedium: results.filter((r) => r.sensitiveLevel === 'medium').length,
    categories,
    ragChunks,
    aiModel,
    csvPath,
    reportPath: path.join(options.inputDir, 'analysis-report.html'),
  };
  await writeFile(summary.reportPath, renderAnalysisReport(results, summary, new Date(), options.reportNote), 'utf8');
  return summary;
}

async function analyzeOne(
  row: ManifestRow,
  options: AnalyzeOptions,
  cached: AnalysisRow | undefined,
  docLinks: LinkRow[]
): Promise<{ result: AnalysisRow; chunks: string[] }> {
  const result: AnalysisRow = {
    sourceId: row.sourceId,
    kind: row.kind,
    fileName: row.fileName,
    parentObject: row.parentObject,
    parentId: row.parentId,
    md5: row.md5,
    textStatus: 'unsupported',
    characters: 0,
    sensitiveLevel: 'none',
    sensitiveFound: '',
    category: '',
    summary: '',
    containsPersonalData: '',
    aiModel: '',
    error: '',
    chunks: 0,
  };

  let redacted = '';
  try {
    const extracted = await extractText(toLocal(options.inputDir, row.localPath), row.fileName);
    if (!extracted) return { result, chunks: [] };
    if (!extracted.text.trim()) {
      result.textStatus = 'empty';
      return { result, chunks: [] };
    }
    result.textStatus = 'extracted';
    result.characters = extracted.text.length;
    const detection = detectSensitive(extracted.text);
    result.sensitiveLevel = detection.level;
    result.sensitiveFound = describeCounts(detection.counts);
    redacted = detection.redacted;
  } catch (err) {
    result.textStatus = 'error';
    result.error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    return { result, chunks: [] };
  }

  if (options.llm) {
    if (cached && cached.md5 === row.md5 && cached.aiModel === options.llm.name && cached.category && !cached.error) {
      result.category = cached.category;
      result.summary = cached.summary;
      result.containsPersonalData = cached.containsPersonalData;
      result.aiModel = cached.aiModel;
    } else {
      try {
        const reply = await options.llm.complete(SYSTEM_PROMPT, buildUserPrompt(row.fileName, row.parentObject, redacted, options.maxChars));
        const c = parseClassification(reply);
        result.category = c.category;
        result.summary = c.summary;
        result.containsPersonalData = c.containsPersonalData ? 'yes' : 'no';
        result.aiModel = options.llm.name;
      } catch (err) {
        result.error = `AI: ${(err instanceof Error ? err.message : String(err)).slice(0, 280)}`;
      }
    }
  }

  const chunks: string[] = [];
  if (options.rag && !(options.ragExcludeSensitive && result.sensitiveLevel === 'high')) {
    const linked = [...new Set(docLinks.filter((l) => l.linkedObject !== 'User').map((l) => l.linkedEntityId))];
    chunkText(redacted).forEach((text, i, all) => {
      chunks.push(
        JSON.stringify({
          id: `${row.sourceId}#${i + 1}`,
          text,
          metadata: {
            sourceId: row.sourceId,
            contentDocumentId: row.contentDocumentId || undefined,
            kind: row.kind,
            title: row.title,
            fileName: row.fileName,
            parentObject: row.parentObject,
            parentId: row.parentId,
            linkedRecordIds: linked.length ? linked : [row.parentId].filter(Boolean),
            category: result.category || undefined,
            sensitiveFound: result.sensitiveFound || undefined,
            chunk: i + 1,
            chunks: all.length,
          },
        })
      );
    });
    result.chunks = chunks.length;
  }
  return { result, chunks };
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderAnalysisReport(rows: AnalysisRow[], s: AnalyzeSummary, generatedAt = new Date(), note?: string): string {
  const cats = Object.entries(s.categories).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...cats.map(([, n]) => n));
  const sensitive = rows.filter((r) => r.sensitiveLevel !== 'none').sort((a, b) => (a.sensitiveLevel === 'high' ? -1 : 1) - (b.sensitiveLevel === 'high' ? -1 : 1));
  const tile = (n: number | string, label: string, tone = ''): string => `<div class="card tile ${tone}"><b>${n}</b><span>${label}</span></div>`;
  const table = (list: AnalysisRow[]): string =>
    list
      .slice(0, 300)
      .map(
        (r) => `<tr>
        <td><div class="fn">${esc(r.fileName)}</div><div class="sub">${esc(r.parentObject)} · ${esc(r.parentId)}</div></td>
        <td>${r.category ? `<span class="cat">${esc(r.category)}</span>` : '<span class="sub">—</span>'}${r.summary ? `<div class="sum">${esc(r.summary)}</div>` : ''}</td>
        <td>${r.sensitiveLevel === 'none' ? '<span class="sub">None found</span>' : `<span class="lvl lvl-${r.sensitiveLevel}">${r.sensitiveLevel}</span> <span class="sub">${esc(r.sensitiveFound)}</span>`}</td>
        <td class="sub">${r.textStatus === 'extracted' ? `${r.characters.toLocaleString('en-US')} chars` : esc(r.textStatus)}${r.error ? `<div class="err">${esc(r.error)}</div>` : ''}</td>
      </tr>`
      )
      .join('');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>FileLift AI document analysis</title>
<style>
  :root { --ink:#0f172a; --muted:#64748b; --line:#e2e8f0; --bg:#f8fafc; --hi:#b91c1c; --md:#a16207; --ai:#6d28d9; }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color:var(--ink); background:var(--bg); }
  header { background:linear-gradient(135deg,#0c4a6e,#312e81); color:#fff; padding:26px 0 80px; }
  .wrap { max-width:1080px; margin:0 auto; padding:0 24px; }
  .brand { font-weight:700; font-size:18px; } .brand small { font-weight:500; opacity:.75; margin-left:8px; }
  .meta { opacity:.85; font-size:14px; margin-top:8px; }
  .banner { display:inline-block; margin-top:10px; padding:3px 10px; border-radius:999px; background:rgba(250,204,21,.18); color:#fde68a; font-size:12.5px; font-weight:600; }
  main { margin-top:-56px; padding-bottom:40px; }
  .card { background:#fff; border:1px solid var(--line); border-radius:14px; box-shadow:0 8px 24px rgba(15,23,42,.06); }
  .tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; }
  .tile { padding:16px 18px; } .tile b { display:block; font-size:28px; } .tile span { color:var(--muted); font-size:13px; }
  .tile.hi b { color:var(--hi); } .tile.md b { color:var(--md); } .tile.ai b { color:var(--ai); }
  h2 { font-size:17px; margin:28px 0 10px; }
  .bars { padding:16px 20px; } .bar { display:grid; grid-template-columns:220px 1fr 40px; gap:12px; align-items:center; margin:6px 0; font-size:14px; }
  .bar i { display:block; height:10px; border-radius:99px; background:linear-gradient(90deg,#8b5cf6,#22d3ee); }
  table { width:100%; border-collapse:collapse; } td, th { text-align:left; padding:10px 16px; border-bottom:1px solid var(--line); vertical-align:top; font-size:14px; }
  th { font-size:12px; text-transform:uppercase; letter-spacing:.5px; color:var(--muted); background:#f8fafc; }
  .fn { font-weight:600; } .sub { color:var(--muted); font-size:13px; } .sum { margin-top:4px; color:#334155; }
  .cat { background:#ede9fe; color:var(--ai); padding:2px 8px; border-radius:6px; font-size:12.5px; font-weight:600; }
  .lvl { padding:2px 8px; border-radius:6px; font-size:12px; font-weight:700; text-transform:uppercase; color:#fff; }
  .lvl-high { background:var(--hi); } .lvl-medium { background:var(--md); }
  .err { color:var(--hi); font-size:12.5px; margin-top:4px; }
  .note { color:var(--muted); font-size:13px; margin-top:10px; }
</style></head>
<body>
<header><div class="wrap">
  <div class="brand">FileLift AI <small>Document analysis</small></div>
  <div class="meta">Generated ${esc(generatedAt.toISOString().replace('T', ' ').slice(0, 16))} UTC · Sensitive data detected locally${s.aiModel ? ` · Classified with ${esc(s.aiModel)} (redacted text only)` : ' · AI classification off'}</div>
  ${note ? `<span class="banner">${esc(note)}</span>` : ''}
</div></header>
<main class="wrap">
  <div class="tiles">
    ${tile(s.analyzed, 'Items analyzed')}
    ${tile(s.textExtracted, 'Text extracted')}
    ${tile(s.sensitiveHigh, 'High-sensitivity documents', 'hi')}
    ${tile(s.sensitiveMedium, 'Contain contact details or dates of birth', 'md')}
    ${tile(Object.keys(s.categories).length || '—', 'Document categories', 'ai')}
    ${tile(s.ragChunks || '—', 'RAG chunks written', 'ai')}
  </div>
  ${cats.length ? `<h2>Documents by category</h2><div class="card bars">${cats.map(([c, n]) => `<div class="bar"><span>${esc(c)}</span><i style="width:${Math.max(4, (n / max) * 100)}%"></i><b>${n}</b></div>`).join('')}</div>` : ''}
  <h2>Documents with sensitive data</h2>
  <div class="card">${sensitive.length ? `<table><thead><tr><th>Document</th><th>Category</th><th>Sensitive data</th><th>Text</th></tr></thead><tbody>${table(sensitive)}</tbody></table>` : '<p style="padding:16px 20px">None found.</p>'}</div>
  <h2>All documents</h2>
  <div class="card"><table><thead><tr><th>Document</th><th>Category</th><th>Sensitive data</th><th>Text</th></tr></thead><tbody>${table(rows)}</tbody></table></div>
  <p class="note">Values are never shown. Counts come from local pattern checks with validation (Luhn, ABA and IBAN checksums), and only redacted text is sent to the AI model. Review findings before relying on them; automated detection can miss or over-flag data.</p>
</main>
</body></html>`;
}
