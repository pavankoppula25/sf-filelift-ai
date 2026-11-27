import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import * as path from 'node:path';

/**
 * Append-only progress log (one JSON object per line). Each finished item is
 * written as soon as it completes, so a crash or Ctrl+C loses nothing and
 * --resume can skip what is already done.
 */
export class ProgressLog<T extends { sourceId: string }> {
  private readonly entries = new Map<string, T>();

  private constructor(private readonly file: string) {}

  public static async open<T extends { sourceId: string }>(file: string, resume: boolean): Promise<ProgressLog<T>> {
    const log = new ProgressLog<T>(file);
    await mkdir(path.dirname(file), { recursive: true });
    if (!resume) {
      await rm(file, { force: true });
      return log;
    }
    let text = '';
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return log;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as T;
        log.entries.set(entry.sourceId, entry);
      } catch {
        // A line cut off by a crash; that item simply runs again.
      }
    }
    return log;
  }

  public get(sourceId: string): T | undefined {
    return this.entries.get(sourceId);
  }

  public async record(entry: T): Promise<void> {
    this.entries.set(entry.sourceId, entry);
    await appendFile(this.file, JSON.stringify(entry) + '\n', 'utf8');
  }

  public all(): T[] {
    return [...this.entries.values()];
  }
}
