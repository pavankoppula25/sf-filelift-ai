import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as path from 'node:path';
import { Kind } from './types.js';

const FOLDER: Record<Kind, string> = { file: 'files', attachment: 'attachments', note: 'notes', document: 'documents' };

/** Makes a name safe on Windows, macOS and Linux, and keeps it reasonably short. */
export function sanitize(name: string, maxLength = 100): string {
  const cleaned = (name ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  const safe = cleaned.length > 0 ? cleaned : 'untitled';
  return safe.length > maxLength ? safe.slice(0, maxLength).trim() : safe;
}

export function splitExtension(fileName: string): { base: string; ext: string } {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0 || dot === fileName.length - 1) return { base: fileName, ext: '' };
  return { base: fileName.slice(0, dot), ext: fileName.slice(dot + 1) };
}

/**
 * Where an item is stored inside the export folder, relative and with forward slashes:
 *   files/Account/001.../Signed Contract__069....pdf
 * The record Id folder keeps every file next to its record; the Salesforce Id in the
 * name keeps two files with the same title from overwriting each other.
 */
export function relativePath(kind: Kind, parentObject: string, parentId: string, title: string, id: string, ext: string): string {
  const name = `${sanitize(title)}__${id}${ext ? '.' + sanitize(ext, 20) : ''}`;
  return [FOLDER[kind], sanitize(parentObject || 'Unlinked', 80), sanitize(parentId || 'none', 18), name].join('/');
}

export function toLocal(root: string, relative: string): string {
  return path.join(root, ...relative.split('/'));
}

export async function md5OfFile(filePath: string): Promise<string> {
  const hash = createHash('md5');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

export function md5OfText(text: string): string {
  return createHash('md5').update(text, 'utf8').digest('hex');
}

/** Salesforce Ids are case-sensitive at 15 characters; 18-character Ids add a case-safe suffix. */
export function id15(id: string): string {
  return (id ?? '').trim().slice(0, 15);
}
