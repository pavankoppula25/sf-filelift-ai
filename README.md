# FileLift AI: Salesforce File Export, Analysis & Migration

**Export, analyze and migrate Salesforce Files, Attachments and Notes with their record links intact: checksum-verified, resumable, AI-assisted, and ready to re-import into another org.**

```bash
sf plugins install sf-filelift-ai

sf filelift export --target-org oldorg --output-dir ./export
sf filelift analyze --input-dir ./export --ai-provider anthropic --rag
sf filelift import --target-org neworg --input-dir ./export --id-map accounts.csv --id-map cases.csv
```

---

## Why

Files are usually the hardest part of a Salesforce migration, org merge or archive:

- **Data Loader** exports file contents as base64 text inside a CSV, which isn't workable for gigabytes of documents.
- **Weekly Data Export** gives you the files, but not *which record each file belongs to*.
- A file can be linked to **several records at once** (an Account, a Case and an Opportunity), and that sharing is lost in a simple download.
- Large exports fail halfway, and starting over wastes hours and API calls.
- In banking, healthcare and legal work, **how a document changed over time** can matter as much as its final version, but most tools only move the latest copy.
- Nobody can prove that every file arrived intact.

FileLift AI handles each of these.

## What gets exported

By default, FileLift AI exports **every kind of file content from every object**, Classic and Lightning, so nothing is left behind when you decommission an org or move to a new one.

| Content | Where it lives in Salesforce | Exported | Re-imported as |
|---|---|---|---|
| **Files** (Lightning) | `ContentVersion` on any record, in Chatter posts and in Libraries | ✅ With every record link, and optionally every version | Files, re-linked to the new records |
| **Enhanced Notes** (Lightning) | `ContentNote` (stored as `.snote` Files) | ✅ Counted separately | Enhanced Notes |
| **Attachments** (Classic) | `Attachment` on any record, including emails and activities | ✅ | Files on the new records |
| **Notes** (Classic) | `Note` on any record | ✅ As text | Classic Notes |
| **Documents** (Classic) | `Document` in Documents-tab folders | ✅ Grouped by folder | Files, in a mapped Library or in the running user's Files |

Use `--objects` to limit an export to some objects, or `--include` to pick content types. The export summary lists **how many items came from each object**, so you can check the inventory against the source org before it's switched off.

## Decommissioning an org or moving to a new one

1. **Export everything with history:** `sf filelift export --target-org oldorg --output-dir ./archive --all-versions`. Run it as a user with **View All Data** and **Query All Files**, or files the user can't see are missed.
2. **Check the inventory:** compare the per-object counts with what the business expects. Keep `manifest.csv` as the audit record of every document and where it lived.
3. **Find sensitive documents:** `sf filelift analyze --input-dir ./archive` flags files with personal, financial or health data, so you can decide on retention before archiving or moving them.
4. **Keep the archive, or import it:** to move to another org, build Id maps from your migrated records, then run `sf filelift import … --dry-run` followed by the real import with `--keep-audit-dates`.

## Features

| | |
|---|---|
| 📁 **Record-aware export** | Every file is saved under the record it belongs to: `files/Account/001…/Signed Contract__069….pdf` |
| 🔗 **All links kept** | `links.csv` records every record a file is shared with, including share type and visibility |
| 🗂️ **Files, Attachments and Notes** | Modern Files (ContentVersion), classic Attachments and classic Notes |
| 🕘 **Full version history** | `--all-versions` exports every version of each file, and import rebuilds the history in order (Version 1, 2, 3…) with each version's reason for change |
| ✅ **Checksum verification** | Each downloaded file is checked against the MD5 checksum Salesforce stores. Each upload is checked again after import |
| ⏯️ **Resumable** | Progress is saved after every file. `--resume` continues where a crash or Ctrl+C left off |
| ⚡ **Parallel and gentle** | Configurable concurrency, streaming downloads and uploads (no file is held in memory), automatic retry with backoff, and automatic session refresh |
| 🎯 **Filters** | By object, by modified date, by maximum file size, and by type |
| 🚚 **Re-import with Id mapping** | Uploads into the target org, publishes each file to its new record, and recreates every other link |
| 🕐 **Original dates** | `--keep-audit-dates` keeps the original created and modified dates |
| 🧪 **Dry run** | See exactly what would be imported, and what would be skipped, before touching the target org |
| 🔍 **Sensitive data scan** | Finds SSNs, payment cards, bank accounts (with Luhn, ABA and IBAN checks), medical record numbers, dates of birth and contact details inside exported documents, on your machine |
| ✦ **AI classification** | An AI model (Anthropic, OpenAI, or a local Ollama model) sorts each document into a category and summarizes it, using redacted text only |
| 🧠 **RAG-ready corpus** | Writes redacted text chunks that keep their Salesforce record links, for Agentforce, Data Cloud or any vector database |

## Install

Requires Node.js 22+ and the [Salesforce CLI](https://developer.salesforce.com/tools/salesforcecli).

```bash
sf plugins install sf-filelift-ai
```

Or from source:

```bash
git clone https://github.com/pavankoppula25/sf-filelift-ai.git
cd sf-filelift-ai
npm install && npm run build
sf plugins link .
```

## Export

```bash
# Everything
sf filelift export --target-org prod --output-dir ./export

# Only files on Accounts and Cases, changed since 2023
sf filelift export --target-org prod --output-dir ./export --objects Account,Case --since 2023-01-01

# Only Files, nothing over 200 MB, 8 downloads at a time
sf filelift export --target-org prod --output-dir ./export --include files --max-size-mb 200 --concurrency 8

# Only the Classic content: Attachments, Notes and Documents
sf filelift export --target-org prod --output-dir ./export --include attachments,notes,documents

# Every version of every loan document, for regulated or audited migrations
sf filelift export --target-org prod --output-dir ./export --objects Loan__c --all-versions

# Continue an interrupted export
sf filelift export --target-org prod --output-dir ./export --resume
```

### What you get

```
export/
├── files/
│   ├── Account/001Ax000003DGb2IAG/Signed Contract__069Ax000001a1bQIAQ.pdf
│   ├── Loan__c/a0BAx00000AbCdEIAV/Credit Memo__069Ax000001a1dSIAQ__v1.pdf   ← with --all-versions
│   ├── Loan__c/a0BAx00000AbCdEIAV/Credit Memo__069Ax000001a1dSIAQ__v2.pdf
│   └── Case/500Ax000002HkLmIAK/Screenshot__069Ax000001a1cRIAQ.png
├── attachments/
│   └── Case/500Ax000002HkLmIAK/customer-email__00PAx000000aBcDEAU.eml
├── notes/
│   └── Account/001Ax000003DGb2IAG/Call notes__002Ax000000xYzWIAU.txt
├── documents/
│   └── Marketing/00lAx000000AbCdEAG/Brand Guidelines__015Ax000000FgHiJAK.pdf
├── manifest.csv     one row per item: type, Ids, version, name, size, MD5, local path, parent record, dates, status
├── links.csv        every file-to-record link, with share type and visibility
└── summary.json     counts per type and per object, total size and the options used
```

`manifest.csv` opens in Excel and doubles as an audit inventory of every document that was migrated.

## Import into another org

### 1. Build an Id map

FileLift AI needs to know which new record replaced each old record. Most migrations store the old Id in an external Id field, for example `Legacy_Id__c`, which gives you the map directly:

```bash
sf data query --target-org neworg --result-format csv \
  --query "SELECT Legacy_Id__c, Id FROM Account WHERE Legacy_Id__c != null" > accounts.csv
sf data query --target-org neworg --result-format csv \
  --query "SELECT Legacy_Id__c, Id FROM Case WHERE Legacy_Id__c != null" > cases.csv
```

Any CSV whose first two columns are *old Id, new Id* works. 15- and 18-character Ids both match.

### 2. Dry run

```bash
sf filelift import --target-org neworg --input-dir ./export --id-map accounts.csv --id-map cases.csv --dry-run
```

`dry-run-results.csv` lists every item that would be imported, and every item that would be skipped because its record isn't in the map.

### 3. Import

```bash
sf filelift import --target-org neworg --input-dir ./export --id-map accounts.csv --id-map cases.csv --keep-audit-dates
```

For each item, FileLift AI:

1. Uploads it as a Salesforce File, published to its main record (classic Attachments become Files). With version history, the oldest version is uploaded first and each later version is added to the same file, in order
2. Compares the checksum Salesforce calculates with the original
3. Recreates the file's other record links with the same share type and visibility
4. Recreates classic Notes on their new parent

`import-results.csv` shows the outcome per item, and `file-id-map.csv` maps old files to new ones. If anything fails, fix the cause and run again with `--resume`: only the unfinished items are retried.

## Analyze with AI

`sf filelift analyze` works on an export folder, before you import it anywhere. It doesn't connect to Salesforce.

```bash
# Sensitive data scan only. Nothing leaves your machine
sf filelift analyze --input-dir ./export

# Add AI classification and summaries (set ANTHROPIC_API_KEY first)
sf filelift analyze --input-dir ./export --ai-provider anthropic

# Fully local AI with Ollama, plus a RAG corpus that leaves out high-sensitivity documents
sf filelift analyze --input-dir ./export --ai-provider ollama --ai-model llama3.1 --rag --rag-exclude-sensitive
```

![FileLift AI document analysis report](docs/images/sample-analysis.png)

*Sample report from invented demo documents and a stand-in model. The source is [`examples/make-sample-analysis.ts`](examples/make-sample-analysis.ts).*

What it does for each document:

1. **Reads the text** of PDF, Word (.docx), plain text, CSV, HTML, email (.eml) and note files. Images, spreadsheets and archives are listed as unsupported.
2. **Finds sensitive data locally** and replaces every value with a label such as `[REDACTED:SSN]`. Matches are validated (Luhn for cards, ABA checksum for routing numbers, mod-97 for IBANs) to keep false alarms down.
3. **Optionally asks an AI model** to sort the document into one of 14 categories (contracts, invoices, loan documents, medical records…) and write a two-sentence summary. Only redacted text is sent, and the model is told to treat the document as data, not instructions. Its answer is validated against the category list.
4. **Optionally writes a RAG corpus** (`rag/corpus.jsonl`): redacted text chunks, each carrying the Salesforce record Ids it's linked to, its category and its sensitive-data flags, so a retrieval system can respect which records a document belongs to.

Output: `analysis-report.html` (summary, categories, documents with sensitive data), `analysis.csv` (one row per document) and, with `--rag`, `rag/corpus.jsonl`. Results are cached, so re-running doesn't send unchanged documents to the AI model again.

| Flag | Default | Description |
|---|---|---|
| `--ai-provider` | — | `anthropic`, `openai` or `ollama`. Omit for local analysis only |
| `--ai-model` | `claude-haiku-5-5` for Anthropic | Required for `openai` and `ollama` |
| `--ai-max-chars` | `6000` | Most characters of redacted text sent per document |
| `--rag` | off | Write `rag/corpus.jsonl` |
| `--rag-exclude-sensitive` | off | Leave high-sensitivity documents out of the corpus |
| `--all-versions` | off | Analyze every exported version, not only the current one |

> **Privacy:** sensitive-value detection always runs locally. With `--ai-provider anthropic` or `openai`, redacted text leaves your machine for that provider, so check that your company allows it for this data. With `ollama`, nothing leaves your machine. Pattern detection can miss unusual formats, so treat the report as a review aid, not a guarantee.

> **Tip:** Running the import while the target org's triggers, Flows and validation rules are switched off for the loading user avoids automation errors during the load. See the [Automation Bypass Framework](https://github.com/pavankoppula25/Salesforce-Deployment-Automation-Bypass-Framework).

## Permissions

| Step | The running user needs |
|---|---|
| Export everything | **View All Data** and **Query All Files**; without them, only files the user can see are exported. Classic Documents in other users' personal folders also need View All Data |
| Import | Create access on Files and Notes, and access to the target records |
| `--keep-audit-dates` | **Set Audit Fields upon Record Creation** enabled in the org and granted to the user |

## API usage

Export uses a handful of queries, plus one API call per item to download it. Import uses about three calls per file (upload, verify, links). Check *Setup → Company Information → API Requests* before very large runs, and lower `--concurrency` on busy production orgs.

## Limitations

- Without `--all-versions`, only the current version of each file is exported, which is faster and uses less storage in the target org.
- `--max-size-mb` and `--since` select files by their current version. With `--all-versions`, every earlier version of a selected file comes along.
- Files posted to Chatter feeds export like any other File, but the feed post itself isn't recreated.
- Uploads connect directly to Salesforce and don't go through an HTTP proxy.
- `analyze` reads text-based formats, PDF and Word. Scanned PDFs (images of text), spreadsheets and PowerPoint files aren't read yet.

## Development

```bash
npm install
npm run build
npm test   # runs against an in-memory fake org, no Salesforce login needed
```

## Roadmap

- [x] All file versions, not only the latest (`--all-versions`)
- [ ] Library (ContentWorkspace) folder structure
- [ ] Enhanced Notes (ContentNote) conversion option for classic Notes
- [ ] Export straight to Amazon S3 or Azure Blob Storage
- [ ] HTML report of an export or import
- [ ] Read text from spreadsheets, PowerPoint and scanned PDFs (OCR)
- [ ] Push the RAG corpus straight to Data Cloud or a vector database

## Author

**Pavan Koppula**, Senior Salesforce Developer. [LinkedIn](https://www.linkedin.com/in/pavan-koppula-a615a4159/) · [Trailblazer](https://www.salesforce.com/trailblazer/pkoppula6)

## License

MIT © Pavan Koppula
