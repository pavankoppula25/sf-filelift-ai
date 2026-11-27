import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Connection } from '@salesforce/core';

export interface DownloadResult {
  bytes: number;
  md5: string;
}

export interface InsertResult {
  success: boolean;
  id?: string;
  error?: string;
}

/** Everything FileLift needs from an org. Tests swap in a fake. */
export interface OrgClient {
  query<T extends Record<string, unknown>>(soql: string): Promise<T[]>;
  /** Maps a 3-character Id prefix to its object API name, for example 001 → Account. */
  keyPrefixes(): Promise<Map<string, string>>;
  /** Streams a binary field (for example sobjects/ContentVersion/068.../VersionData) to a file. */
  download(apiPath: string, destination: string): Promise<DownloadResult>;
  /** Creates a ContentVersion from a file on disk and returns its Id. */
  uploadContentVersion(fields: Record<string, unknown>, filePath: string, fileName: string): Promise<string>;
  insert(sobject: string, records: Array<Record<string, unknown>>): Promise<InsertResult[]>;
}

export class HttpError extends Error {
  public constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

/** Retries transient failures with exponential backoff, and refreshes an expired session once. */
export async function withRetry<T>(work: () => Promise<T>, refresh: () => Promise<void>, attempts = 5): Promise<T> {
  let refreshed = false;
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      const status = err instanceof HttpError ? err.status : undefined;
      if (status === 401 && !refreshed) {
        refreshed = true;
        await refresh();
        continue;
      }
      const network = status === undefined && err instanceof Error && /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed/i.test(err.message);
      if (attempt >= attempts || !(network || (status !== undefined && RETRYABLE.has(status)))) {
        throw err;
      }
      const delay = Math.min(30_000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** OrgClient backed by a Salesforce CLI connection. */
export class SalesforceClient implements OrgClient {
  public constructor(private readonly conn: Connection) {}

  public async query<T extends Record<string, unknown>>(soql: string): Promise<T[]> {
    const result = await this.conn.autoFetchQuery(soql, { maxFetch: 5_000_000 });
    return result.records as unknown as T[];
  }

  public async keyPrefixes(): Promise<Map<string, string>> {
    const global = await this.conn.describeGlobal();
    const map = new Map<string, string>();
    for (const s of global.sobjects) {
      if (s.keyPrefix) map.set(s.keyPrefix, s.name);
    }
    return map;
  }

  public async download(apiPath: string, destination: string): Promise<DownloadResult> {
    return withRetry(() => this.downloadOnce(apiPath, destination), () => this.refresh());
  }

  public async uploadContentVersion(fields: Record<string, unknown>, filePath: string, fileName: string): Promise<string> {
    return withRetry(() => this.uploadOnce(fields, filePath, fileName), () => this.refresh());
  }

  public async insert(sobject: string, records: Array<Record<string, unknown>>): Promise<InsertResult[]> {
    const results: InsertResult[] = [];
    for (let i = 0; i < records.length; i += 200) {
      const batch = records.slice(i, i + 200);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const saved = (await this.conn.sobject(sobject).create(batch as any, { allOrNone: false })) as unknown as Array<{
        success: boolean;
        id?: string;
        errors?: Array<{ message?: string } | string>;
      }>;
      for (const r of saved) {
        const error = (r.errors ?? []).map((e) => (typeof e === 'string' ? e : e.message ?? '')).join('; ');
        results.push({ success: r.success, id: r.id, error: error || undefined });
      }
    }
    return results;
  }

  private url(apiPath: string): string {
    return `${this.conn.instanceUrl}/services/data/v${this.conn.getApiVersion()}/${apiPath.replace(/^\//, '')}`;
  }

  private async refresh(): Promise<void> {
    await this.conn.refreshAuth();
  }

  private async downloadOnce(apiPath: string, destination: string): Promise<DownloadResult> {
    const res = await fetch(this.url(apiPath), { headers: { Authorization: `Bearer ${this.conn.accessToken}` } });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new HttpError(res.status, `Download failed (${res.status}): ${text.slice(0, 300)}`);
    }
    await mkdir(path.dirname(destination), { recursive: true });
    const partial = `${destination}.part`;
    const hash = createHash('md5');
    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        hash.update(chunk);
        bytes += chunk.length;
        done(null, chunk);
      },
    });
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await pipeline(Readable.fromWeb(res.body as any), counter, createWriteStream(partial));
      await rename(partial, destination);
    } catch (err) {
      await rm(partial, { force: true });
      throw err;
    }
    return { bytes, md5: hash.digest('hex') };
  }

  /** Multipart upload streams the file, so large files are never held in memory (limit 2 GB). */
  private async uploadOnce(fields: Record<string, unknown>, filePath: string, fileName: string): Promise<string> {
    const boundary = `filelift-${randomBytes(12).toString('hex')}`;
    const safeName = fileName.replace(/["\r\n]/g, '_');
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="entity_content"\r\nContent-Type: application/json\r\n\r\n` +
        `${JSON.stringify(fields)}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="VersionData"; filename="${safeName}"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n'
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const size = (await stat(filePath)).size;
    const target = new URL(this.url('sobjects/ContentVersion'));

    return new Promise<string>((resolve, reject) => {
      const req = httpsRequest(
        {
          method: 'POST',
          hostname: target.hostname,
          port: target.port || 443,
          path: target.pathname,
          headers: {
            Authorization: `Bearer ${this.conn.accessToken}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': head.length + size + tail.length,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(new HttpError(status, `Upload failed (${status}): ${body.slice(0, 300)}`));
              return;
            }
            try {
              resolve((JSON.parse(body) as { id: string }).id);
            } catch {
              reject(new Error(`Unexpected upload response: ${body.slice(0, 300)}`));
            }
          });
        }
      );
      req.on('error', reject);
      req.write(head);
      const file = createReadStream(filePath);
      file.on('error', (err) => req.destroy(err));
      file.on('end', () => req.end(tail));
      file.pipe(req, { end: false });
    });
  }
}
