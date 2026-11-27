import * as path from 'node:path';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { analyzeExport, AnalyzeSummary } from '../../ai/analyzer.js';
import { AnthropicClient, LlmClient, OllamaClient, OpenAiClient } from '../../ai/llm.js';

export default class Analyze extends SfCommand<AnalyzeSummary> {
  public static readonly summary = 'Analyze an export with AI: find sensitive data, classify and summarize documents, and build a RAG corpus.';
  public static readonly description =
    'Reads the text of exported files (PDF, Word, text, HTML, email, CSV and notes), finds sensitive data on your machine, ' +
    'and redacts it. With --ai-provider, the redacted text is classified and summarized by an AI model. With --rag, it writes ' +
    'rag/corpus.jsonl: text chunks with their Salesforce record links, ready for Agentforce, Data Cloud or a vector database. ' +
    'Does not connect to Salesforce.';
  public static readonly examples = [
    '<%= config.bin %> <%= command.id %> --input-dir ./export',
    '<%= config.bin %> <%= command.id %> --input-dir ./export --ai-provider anthropic',
    '<%= config.bin %> <%= command.id %> --input-dir ./export --ai-provider ollama --ai-model llama3.1 --rag --rag-exclude-sensitive',
  ];

  public static readonly flags = {
    'input-dir': Flags.directory({ summary: 'Folder created by sf filelift export.', required: true, exists: true }),
    'ai-provider': Flags.option({
      summary: 'AI model provider for classification and summaries. Omit to run only local analysis.',
      options: ['anthropic', 'openai', 'ollama'] as const,
    })(),
    'ai-model': Flags.string({ summary: 'Model name. Required for openai and ollama. Anthropic defaults to claude-haiku-5-5.' }),
    'ai-max-chars': Flags.integer({ summary: 'Most characters of redacted text sent per document.', default: 6000, min: 500, max: 100_000 }),
    'ollama-url': Flags.string({ summary: 'Ollama server address.', default: 'http://localhost:11434' }),
    rag: Flags.boolean({ summary: 'Write rag/corpus.jsonl with redacted text chunks and record links.', default: false }),
    'rag-exclude-sensitive': Flags.boolean({ summary: 'Leave documents with high-sensitivity data out of the RAG corpus.', default: false }),
    'all-versions': Flags.boolean({ summary: 'Analyze every exported version, not only the current one.', default: false }),
    concurrency: Flags.integer({ summary: 'Documents analyzed in parallel.', default: 4, min: 1, max: 16 }),
  };

  public async run(): Promise<AnalyzeSummary> {
    const { flags } = await this.parse(Analyze);
    const llm = this.buildClient(flags['ai-provider'], flags['ai-model'], flags['ollama-url']);
    if (llm && flags['ai-provider'] !== 'ollama') {
      this.log(`Sensitive values are redacted on this machine before any text is sent to ${llm.name}.`);
    }

    this.spinner.start('Analyzing documents');
    const summary = await analyzeExport({
      inputDir: path.resolve(flags['input-dir']),
      llm,
      maxChars: flags['ai-max-chars'],
      rag: flags.rag,
      ragExcludeSensitive: flags['rag-exclude-sensitive'],
      allVersions: flags['all-versions'],
      concurrency: flags.concurrency,
      onProgress: (done, total) => {
        this.spinner.status = `${done}/${total}`;
      },
    });
    this.spinner.stop();

    this.log(`Analyzed ${summary.analyzed} item(s); text read from ${summary.textExtracted}.`);
    this.log(`  High-sensitivity documents:   ${summary.sensitiveHigh}`);
    this.log(`  Contact details or birth dates: ${summary.sensitiveMedium}`);
    if (summary.aiModel) {
      const top = Object.entries(summary.categories).sort((a, b) => b[1] - a[1]).slice(0, 5);
      this.log(`  Categories (${summary.aiModel}): ${top.map(([c, n]) => `${c} ${n}`).join(', ') || 'none'}`);
    }
    if (flags.rag) this.log(`  RAG chunks: ${summary.ragChunks} → rag/corpus.jsonl`);
    this.log(`Report: ${summary.reportPath}`);
    this.log(`Details: ${summary.csvPath}`);
    return summary;
  }

  private buildClient(provider: string | undefined, model: string | undefined, ollamaUrl: string): LlmClient | undefined {
    if (!provider) return undefined;
    if (provider === 'anthropic') {
      const key = process.env.ANTHROPIC_API_KEY;
      if (!key) this.error('Set the ANTHROPIC_API_KEY environment variable to use --ai-provider anthropic.');
      return new AnthropicClient(key, model ?? 'claude-haiku-5-5');
    }
    if (provider === 'openai') {
      const key = process.env.OPENAI_API_KEY;
      if (!key) this.error('Set the OPENAI_API_KEY environment variable to use --ai-provider openai.');
      if (!model) this.error('--ai-model is required with --ai-provider openai.');
      return new OpenAiClient(key, model);
    }
    if (!model) this.error('--ai-model is required with --ai-provider ollama, for example --ai-model llama3.1.');
    return new OllamaClient(ollamaUrl, model);
  }
}
