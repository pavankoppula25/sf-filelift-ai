import * as path from 'node:path';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { SalesforceClient } from '../../lib/client.js';
import { ExportSummary, exportFiles } from '../../lib/exporter.js';
import { ALL_KINDS, Kind } from '../../lib/types.js';

export default class Export extends SfCommand<ExportSummary> {
  public static readonly summary = 'Export Salesforce Files, Attachments and Notes with their record links.';
  public static readonly description =
    'Downloads each item into a folder per record, verifies every file against the checksum Salesforce stores, ' +
    'and writes manifest.csv and links.csv describing what belongs where. Interrupted exports continue with --resume.';
  public static readonly examples = [
    '<%= config.bin %> <%= command.id %> --target-org prod --output-dir ./export',
    '<%= config.bin %> <%= command.id %> --target-org prod --output-dir ./export --objects Account,Case --since 2023-01-01',
    '<%= config.bin %> <%= command.id %> --target-org prod --output-dir ./export --include files --max-size-mb 200 --resume',
    '<%= config.bin %> <%= command.id %> --target-org prod --output-dir ./export --objects Loan__c --all-versions',
  ];

  public static readonly flags = {
    'target-org': Flags.requiredOrg(),
    'api-version': Flags.orgApiVersion(),
    'output-dir': Flags.directory({ summary: 'Folder to export into.', required: true }),
    include: Flags.string({
      summary: 'What to export: files, attachments, notes, documents. Repeat or comma-separate. Default: all four.',
      multiple: true,
      delimiter: ',',
      options: ['files', 'attachments', 'notes', 'documents'],
    }),
    objects: Flags.string({
      summary: 'Only export items linked to these objects, for example Account,Case,Loan__c.',
      multiple: true,
      delimiter: ',',
    }),
    since: Flags.string({ summary: 'Only items modified on or after this date (YYYY-MM-DD).' }),
    'max-size-mb': Flags.integer({ summary: 'Skip files larger than this many megabytes.', min: 1 }),
    concurrency: Flags.integer({ summary: 'Downloads in parallel. Keep it low on busy production orgs.', default: 4, min: 1, max: 16 }),
    'all-versions': Flags.boolean({
      summary: 'Export every version of each file, not only the current one. Import rebuilds the version history.',
      default: false,
    }),
    resume: Flags.boolean({ summary: 'Continue an interrupted export in the same folder, skipping finished items.', default: false }),
  };

  public async run(): Promise<ExportSummary> {
    const { flags } = await this.parse(Export);
    const conn = flags['target-org'].getConnection(flags['api-version']);
    const outputDir = path.resolve(flags['output-dir']);
    const include: Kind[] = flags.include?.length
      ? flags.include.map((i) => i.replace(/s$/, '') as Kind)
      : ALL_KINDS;

    this.spinner.start('Finding files');
    let lastShown = 0;
    const summary = await exportFiles(new SalesforceClient(conn), {
      outputDir,
      include,
      objects: flags.objects ?? [],
      since: flags.since,
      maxSizeBytes: flags['max-size-mb'] ? flags['max-size-mb'] * 1024 * 1024 : undefined,
      concurrency: flags.concurrency,
      allVersions: flags['all-versions'],
      resume: flags.resume,
      onProgress: (done, total) => {
        const now = Date.now();
        if (now - lastShown > 500 || done === total) {
          lastShown = now;
          this.spinner.status = `${done}/${total}`;
        }
      },
    });
    this.spinner.stop();

    this.log(`Exported to ${outputDir}`);
    this.log(`  Files:       ${summary.exported.file}${flags['all-versions'] ? ' (versions)' : ''}`);
    this.log(`  Attachments: ${summary.exported.attachment}`);
    this.log(`  Enhanced Notes (in Files): ${summary.enhancedNotes}`);
    this.log(`  Notes:       ${summary.exported.note}`);
    this.log(`  Documents:   ${summary.exported.document}`);
    this.log(`  Size:        ${(summary.bytes / 1024 / 1024).toFixed(1)} MB`);
    this.log(`  Record links: ${summary.links}`);
    const objects = Object.entries(summary.byObject).sort((a, b) => b[1] - a[1]);
    if (objects.length) {
      this.log(`  By object (${objects.length}):`);
      for (const [object, n] of objects) this.log(`    ${object.padEnd(30)} ${n}`);
    }
    if (summary.resumed) this.log(`  Already done in an earlier run: ${summary.resumed}`);
    if (summary.failed) {
      this.warn(`${summary.failed} item(s) failed. See the error column in manifest.csv, then run again with --resume.`);
      process.exitCode = 1;
    }
    return summary;
  }
}
