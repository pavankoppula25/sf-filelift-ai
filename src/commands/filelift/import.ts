import * as path from 'node:path';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { SalesforceClient } from '../../lib/client.js';
import { ImportSummary, importFiles } from '../../lib/importer.js';

export default class Import extends SfCommand<ImportSummary> {
  public static readonly summary = 'Import a FileLift export into another org and re-link every file to its migrated records.';
  public static readonly description =
    'Reads manifest.csv and links.csv from an export folder, maps each source record Id to its new Id using --id-map, ' +
    'uploads each file as a Salesforce File, recreates every record link, and checks the upload against the original checksum. ' +
    'Attachments become Files. Run with --dry-run first.';
  public static readonly examples = [
    '<%= config.bin %> <%= command.id %> --target-org newprod --input-dir ./export --id-map accounts.csv --id-map cases.csv --dry-run',
    '<%= config.bin %> <%= command.id %> --target-org newprod --input-dir ./export --id-map idmap.csv --keep-audit-dates',
  ];

  public static readonly flags = {
    'target-org': Flags.requiredOrg(),
    'api-version': Flags.orgApiVersion(),
    'input-dir': Flags.directory({ summary: 'Folder created by sf filelift export.', required: true, exists: true }),
    'id-map': Flags.file({
      summary: 'CSV of "source record Id,target record Id". Repeat for each object.',
      required: true,
      multiple: true,
      exists: true,
    }),
    concurrency: Flags.integer({ summary: 'Uploads in parallel.', default: 4, min: 1, max: 16 }),
    'dry-run': Flags.boolean({ summary: 'Report what would be imported without changing the org.', default: false }),
    'keep-audit-dates': Flags.boolean({
      summary: 'Keep original created and modified dates. Needs the "Set Audit Fields upon Record Creation" permission.',
      default: false,
    }),
    resume: Flags.boolean({ summary: 'Continue an interrupted import, skipping files already imported.', default: false }),
  };

  public async run(): Promise<ImportSummary> {
    const { flags } = await this.parse(Import);
    const conn = flags['target-org'].getConnection(flags['api-version']);

    this.spinner.start(flags['dry-run'] ? 'Checking what would be imported' : 'Importing');
    let lastShown = 0;
    const summary = await importFiles(new SalesforceClient(conn), {
      inputDir: path.resolve(flags['input-dir']),
      idMapFiles: flags['id-map'],
      concurrency: flags.concurrency,
      dryRun: flags['dry-run'],
      keepAuditDates: flags['keep-audit-dates'],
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

    if (flags['dry-run']) {
      this.log(`Dry run: ${summary.wouldImport} item(s) would be imported, ${summary.skipped} skipped (no matching record in the Id map).`);
    } else {
      this.log(`Imported: ${summary.imported}`);
      this.log(`Skipped (no matching record): ${summary.skipped}`);
      if (summary.resumed) this.log(`Already done in an earlier run: ${summary.resumed}`);
    }
    this.log(`Details: ${summary.resultsPath}`);
    if (summary.failed) {
      this.warn(`${summary.failed} item(s) failed. See the message column in the results, then run again with --resume.`);
      process.exitCode = 1;
    }
    return summary;
  }
}
