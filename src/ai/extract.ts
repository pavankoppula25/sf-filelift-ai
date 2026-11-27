import { readFile, stat } from 'node:fs/promises';
import { strFromU8, unzipSync } from 'fflate';

export type ExtractMethod = 'text' | 'html' | 'docx' | 'pdf';

export interface Extracted {
  text: string;
  method: ExtractMethod;
}

const TEXT_EXTENSIONS = new Set(['txt', 'csv', 'tsv', 'md', 'json', 'xml', 'log', 'eml', 'ics', 'vcf', 'yaml', 'yml', 'rtf', 'snote']);
const HTML_EXTENSIONS = new Set(['html', 'htm']);
/** Files larger than this are not read for analysis. */
export const MAX_EXTRACT_BYTES = 25 * 1024 * 1024;

export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
}

export function isSupported(fileName: string): boolean {
  const ext = extensionOf(fileName);
  return TEXT_EXTENSIONS.has(ext) || HTML_EXTENSIONS.has(ext) || ext === 'docx' || ext === 'pdf';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m);
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Word documents are zip files; the body text is in word/document.xml. */
export function docxToText(bytes: Uint8Array): string {
  const files = unzipSync(bytes, { filter: (f) => f.name === 'word/document.xml' });
  const xml = files['word/document.xml'];
  if (!xml) throw new Error('Not a Word document (word/document.xml is missing).');
  const body = strFromU8(xml)
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n');
  const text = body.replace(/<[^>]+>/g, '');
  return decodeEntities(text).replace(/\n{3,}/g, '\n\n').trim();
}

async function pdfToText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: true });
  return (Array.isArray(text) ? text.join('\n') : text).trim();
}

/** Reads the text of a document, or returns null for formats FileLift cannot read (images, spreadsheets, archives…). */
export async function extractText(filePath: string, fileName: string): Promise<Extracted | null> {
  const ext = extensionOf(fileName);
  if (!isSupported(fileName)) return null;
  const size = (await stat(filePath)).size;
  if (size > MAX_EXTRACT_BYTES) {
    throw new Error(`File is ${(size / 1024 / 1024).toFixed(0)} MB; files over ${MAX_EXTRACT_BYTES / 1024 / 1024} MB are not analyzed.`);
  }
  const bytes = await readFile(filePath);
  if (TEXT_EXTENSIONS.has(ext)) return { text: bytes.toString('utf8'), method: 'text' };
  if (HTML_EXTENSIONS.has(ext)) return { text: htmlToText(bytes.toString('utf8')), method: 'html' };
  if (ext === 'docx') return { text: docxToText(new Uint8Array(bytes)), method: 'docx' };
  return { text: await pdfToText(new Uint8Array(bytes)), method: 'pdf' };
}
