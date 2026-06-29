import 'dotenv/config';
import { readdir, readFile, mkdir } from 'node:fs/promises';
import { join, basename, extname, dirname, resolve } from 'node:path';
import XLSX from 'xlsx';
import { marketingExtractor, marketingSchema, noisySchema, NOISY_FIELDS, type MarketingResult, type NoisyResult } from './mastra/agents/marketing-extractor.js';
import { runMarketingCompare } from './marketing-compare.js';
import { embedQuery, formatFewShot, loadMktEmbeddings, topK } from './marketing-rag.js';

const EMBEDDINGS_FILE = resolve(process.env.MARKETING_EMBEDDINGS_FILE ?? './output/marketing-embeddings.json');
const EMBED_MODEL = process.env.EMBED_MODEL ?? 'text-embedding-3-small';
const RAG_K = Math.max(0, Number(process.env.MARKETING_RAG_K ?? 0));
// Self-consistency ТОЛЬКО по шумным полям (two-tier): 1 полная генерация (все 10 полей) +
// (SC_RUNS-1) компактных вызовов по 4 шумным полям. Голос по шумным полям, остальные — из полной.
const SC_RUNS = Math.max(1, Number(process.env.MARKETING_SC_RUNS ?? 1));

// Аккумулятор токенов по всем вызовам.
const usageTotals = { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, reasoningTokens: 0, calls: 0 };
function accUsage(resp: any) {
  const u = resp?.usage ?? {};
  const pm = (resp?.providerMetadata ?? resp?.experimental_providerMetadata)?.openai ?? {};
  usageTotals.promptTokens += Number(u.promptTokens ?? 0);
  usageTotals.completionTokens += Number(u.completionTokens ?? 0);
  usageTotals.cachedPromptTokens += Number(pm.cachedPromptTokens ?? 0);
  usageTotals.reasoningTokens += Number(pm.reasoningTokens ?? 0);
  usageTotals.calls += 1;
}

// Мажоритарный голос по списку полей; при ничьей — значение из первого результата (полной генерации).
function voteField(key: string, results: Array<Record<string, unknown>>): string {
  const counts = new Map<string, number>();
  for (const r of results) {
    const v = String(r[key] ?? '');
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  let best = String(results[0][key] ?? '');
  let bestN = -1;
  for (const r of results) {
    const v = String(r[key] ?? '');
    const n = counts.get(v) ?? 0;
    if (n > bestN) { bestN = n; best = v; }
  }
  return best;
}

const INPUT_DIRS = (process.env.MARKETING_INPUT_DIR ?? process.env.INPUT_DIR ?? './input')
  .split(/[;,]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => resolve(s));
const OUTPUT_FILE = resolve(
  process.env.MARKETING_OUTPUT_FILE ?? './output/A101_Маркетинговая_информация.xlsx',
);
const REFERENCE_FILE = process.env.MARKETING_REFERENCE_FILE ? resolve(process.env.MARKETING_REFERENCE_FILE) : null;
const REPORT_FILE = resolve(process.env.MARKETING_REPORT_FILE ?? './output/marketing-comparison.json');
const CONCURRENCY = Math.max(1, Number(process.env.MARKETING_CONCURRENCY ?? process.env.CONCURRENCY ?? 8));

const COLUMNS = [
  'id',
  'Источник рекламы',
  'ЖК',
  'Количество комнат',
  'Площадь',
  'Сроки сдачи',
  'Тип отделки',
  'Тип оплаты',
  'Сегмент',
  'Бюджет клиента',
  'Доп. информация',
] as const;

type Row = Record<(typeof COLUMNS)[number], string>;

const SKIP_NAMES = new Set(['combined_dialogs.txt', 'combine_dialogs.py']);

async function listAllFiles(dirs: string[]): Promise<string[]> {
  const all: string[] = [];
  const seen = new Set<string>();
  for (const d of dirs) {
    const entries = await readdir(d, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || SKIP_NAMES.has(e.name)) continue;
      const ext = extname(e.name).toLowerCase();
      if (ext !== '' && ext !== '.txt') continue;
      const id = e.name.replace(/(\.(txt|json))+$/i, '');
      if (seen.has(id)) continue;
      seen.add(id);
      all.push(join(d, e.name));
    }
  }
  return all;
}

function emptyRow(id: string, note: string): Row {
  return {
    id,
    'Источник рекламы': note,
    'ЖК': note,
    'Количество комнат': note,
    'Площадь': note,
    'Сроки сдачи': note,
    'Тип отделки': note,
    'Тип оплаты': note,
    'Сегмент': note,
    'Бюджет клиента': note,
    'Доп. информация': note,
  };
}

async function extractOne(filePath: string, ragEnabled: boolean): Promise<Row> {
  const id = basename(filePath).replace(/(\.(txt|json|docx|md|pdf))+$/i, '');
  const transcription = await readFile(filePath, 'utf-8');

  let userMessage = `Транскрипт диалога:\n\n${transcription}`;
  if (ragEnabled && RAG_K > 0) {
    try {
      const store = await loadMktEmbeddings(EMBEDDINGS_FILE);
      const qvec = await embedQuery(transcription, store.model || EMBED_MODEL);
      const fewshot = formatFewShot(topK(store, qvec, RAG_K, id));
      if (fewshot) {
        userMessage = `${fewshot}\n\n<target_transcript>\n${transcription}\n</target_transcript>\n\nИзвлеки 10 полей для <target_transcript>.`;
      }
    } catch { /* RAG не критичен */ }
  }

  try {
    // 1 полная генерация (все 10 полей)
    const mainResp = await marketingExtractor.generate(userMessage, { output: marketingSchema });
    accUsage(mainResp);
    const c = { ...(mainResp.object as MarketingResult) };

    // (SC_RUNS-1) компактных вызовов по шумным полям + голос
    if (SC_RUNS > 1) {
      const extras = await Promise.all(
        Array.from({ length: SC_RUNS - 1 }, () =>
          marketingExtractor
            .generate(userMessage, { output: noisySchema })
            .then((r) => { accUsage(r); return r.object as NoisyResult; }),
        ),
      );
      const pool: Array<Record<string, unknown>> = [c as unknown as Record<string, unknown>, ...(extras as unknown as Record<string, unknown>[])];
      for (const key of NOISY_FIELDS) {
        (c as Record<string, unknown>)[key] = voteField(key, pool);
      }
    }
    return {
      id,
      'Источник рекламы': c.adSource ?? '',
      'ЖК': c.district ?? '',
      'Количество комнат': c.roomCount ?? '',
      'Площадь': c.square ?? '',
      'Сроки сдачи': c.deliveryTerm ?? '',
      'Тип отделки': c.finishing ?? '',
      'Тип оплаты': c.payment ?? '',
      'Сегмент': c.segment ?? '',
      'Бюджет клиента': c.budget ?? '',
      'Доп. информация': c.additionalInfo ?? '',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return emptyRow(id, `ОШИБКА: ${msg.substring(0, 120)}`);
  }
}

async function processInBatches(files: string[], limit: number, ragEnabled: boolean): Promise<Row[]> {
  const results: Row[] = new Array(files.length);
  let cursor = 0;
  async function worker(workerId: number) {
    while (true) {
      const idx = cursor++;
      if (idx >= files.length) return;
      const file = files[idx];
      console.log(`[w${workerId}] (${idx + 1}/${files.length}) ${basename(file)}`);
      results[idx] = await extractOne(file, ragEnabled);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, (_, i) => worker(i + 1)));
  return results;
}

function writeXlsx(rows: Row[], outPath: string) {
  const ws = XLSX.utils.json_to_sheet(rows, { header: [...COLUMNS] });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Результаты');
  XLSX.writeFile(wb, outPath);
}

async function main() {
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY не задан. Скопируйте .env.example в .env.');
    process.exit(1);
  }
  console.log(`Input:  ${INPUT_DIRS.join(' ; ')}`);
  console.log(`Output: ${OUTPUT_FILE}`);
  console.log(`Model:  ${process.env.MARKETING_MODEL ?? 'gpt-5-mini'}`);
  console.log(`Concurrency: ${CONCURRENCY}`);

  const files = await listAllFiles(INPUT_DIRS);
  if (files.length === 0) {
    console.warn('Не найдено .txt файлов.');
    return;
  }
  console.log(`Найдено файлов: ${files.length}`);

  let ragEnabled = false;
  if (RAG_K > 0) {
    try {
      const store = await loadMktEmbeddings(EMBEDDINGS_FILE);
      console.log(`RAG: ${store.records.length} примеров, top-${RAG_K} в каждый запрос`);
      ragEnabled = true;
    } catch {
      console.warn(`RAG отключён: нет ${EMBEDDINGS_FILE}. Запустите 'npm run marketing-embed'.`);
    }
  }

  const t0 = Date.now();
  const rows = await processInBatches(files, CONCURRENCY, ragEnabled);
  const dt = ((Date.now() - t0) / 1000).toFixed(1);

  await mkdir(dirname(OUTPUT_FILE), { recursive: true });
  writeXlsx(rows, OUTPUT_FILE);

  const errors = rows.filter((r) => r['Источник рекламы'].startsWith('ОШИБКА')).length;
  console.log(`Готово за ${dt}s. Строк: ${rows.length}, ошибок: ${errors}.`);
  console.log(`XLSX: ${OUTPUT_FILE}`);

  // Сводка по токенам
  const u = usageTotals;
  const uncachedPrompt = u.promptTokens - u.cachedPromptTokens;
  console.log(
    `\n=== Токены (LLM-вызовов: ${u.calls}) ===\n` +
    `Prompt:      ${u.promptTokens.toLocaleString()} (cached ${u.cachedPromptTokens.toLocaleString()} = ${(u.promptTokens ? (u.cachedPromptTokens * 100 / u.promptTokens) : 0).toFixed(0)}%, uncached ${uncachedPrompt.toLocaleString()})\n` +
    `Completion:  ${u.completionTokens.toLocaleString()} (в т.ч. reasoning ${u.reasoningTokens.toLocaleString()})\n` +
    `Всего:       ${(u.promptTokens + u.completionTokens).toLocaleString()}\n` +
    `На файл (ср): ${rows.length ? Math.round((u.promptTokens + u.completionTokens) / rows.length).toLocaleString() : 0}`,
  );

  if (REFERENCE_FILE) {
    await runMarketingCompare(REFERENCE_FILE, OUTPUT_FILE, REPORT_FILE);
  } else {
    console.log('MARKETING_REFERENCE_FILE не задан — сверка пропущена. Запустите `npm run marketing-compare`.');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
