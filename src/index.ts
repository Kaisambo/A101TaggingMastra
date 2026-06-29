import 'dotenv/config';
import { readdir, readFile, mkdir } from 'node:fs/promises';
import { join, basename, extname, dirname, resolve } from 'node:path';
import * as XLSX from 'xlsx';
import { mastra } from './mastra/index.js';
import { tagSchema, type TagResult, callTagger } from './mastra/agents/call-tagger.js';
void mastra;
import { runCompare } from './compare.js';
import { embedQuery, formatFewShot, loadEmbeddings, topK } from './rag.js';

const EMBEDDINGS_FILE = resolve(process.env.EMBEDDINGS_FILE ?? './output/embeddings.json');
const EMBED_MODEL = process.env.EMBED_MODEL ?? 'text-embedding-3-small';
const RAG_K = Math.max(0, Number(process.env.RAG_K ?? 5));

const INPUT_DIRS = (process.env.INPUT_DIR ?? './input')
  .split(/[;,]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => resolve(s));
const OUTPUT_FILE = resolve(
  process.env.OUTPUT_FILE ?? './output/A101_Тегирование_звонков.xlsx',
);
const REFERENCE_FILE = process.env.REFERENCE_FILE ? resolve(process.env.REFERENCE_FILE) : null;
const REPORT_FILE = resolve(process.env.REPORT_FILE ?? './output/comparison.json');
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY ?? 4));

type Row = {
  'ID звонка': string;
  Тег: string;
  'Описание тега': string;
};

const SKIP_NAMES = new Set(['combined_dialogs.txt', 'combine_dialogs.py']);

async function listTranscriptFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .filter((e) => !SKIP_NAMES.has(e.name))
    .map((e) => join(dir, e.name))
    .filter((p) => {
      const ext = extname(p).toLowerCase();
      return ext === '' || ext === '.txt';
    });
}

async function listAllTranscriptFiles(dirs: string[]): Promise<string[]> {
  const all: string[] = [];
  const seen = new Set<string>();
  for (const d of dirs) {
    for (const f of await listTranscriptFiles(d)) {
      const key = basename(f).replace(/(\.(txt|json))+$/i, '');
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(f);
    }
  }
  return all;
}

async function tagOne(filePath: string, ragEnabled: boolean): Promise<Row> {
  const fileName = basename(filePath);
  const fileId = fileName.replace(/(\.(txt|json))+$/i, '');
  const transcription = await readFile(filePath, 'utf-8');

  let userMessage = transcription;
  if (ragEnabled && RAG_K > 0) {
    try {
      const store = await loadEmbeddings(EMBEDDINGS_FILE);
      const qvec = await embedQuery(transcription, store.model || EMBED_MODEL);
      const neighbors = topK(store, qvec, RAG_K, fileId);
      const fewshot = formatFewShot(neighbors);
      if (fewshot) {
        userMessage = `${fewshot}\n\n<target_transcript>\n${transcription}\n</target_transcript>\n\nКлассифицируй <target_transcript>. Похожие примеры выше — ориентир для тонких различий.`;
      }
    } catch (e) {
      // RAG не критичен — продолжаем без него
    }
  }

  try {
    const response = await callTagger.generate(userMessage, {
      output: tagSchema,
    });
    const parsed = response.object as TagResult;
    return {
      'ID звонка': fileId,
      Тег: parsed.selectedTag,
      'Описание тега': parsed.selectedTagDesc,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      'ID звонка': fileId,
      Тег: 'ОШИБКА ПАРСИНГА',
      'Описание тега': msg.substring(0, 500),
    };
  }
}

async function processInBatches(
  files: string[],
  limit: number,
  ragEnabled: boolean,
): Promise<Row[]> {
  const results: Row[] = new Array(files.length);
  let cursor = 0;

  async function worker(workerId: number) {
    while (true) {
      const idx = cursor++;
      if (idx >= files.length) return;
      const file = files[idx];
      console.log(`[w${workerId}] (${idx + 1}/${files.length}) ${basename(file)}`);
      results[idx] = await tagOne(file, ragEnabled);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, files.length) }, (_, i) => worker(i + 1)),
  );
  return results;
}

function writeXlsx(rows: Row[], outPath: string) {
  const ws = XLSX.utils.json_to_sheet(rows, {
    header: ['ID звонка', 'Тег', 'Описание тега'],
  });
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
  console.log(`Concurrency: ${CONCURRENCY}`);

  const files = await listAllTranscriptFiles(INPUT_DIRS);
  if (files.length === 0) {
    console.warn('В INPUT_DIR не найдено .txt файлов.');
    return;
  }
  console.log(`Найдено файлов: ${files.length}`);

  let ragEnabled = false;
  if (RAG_K > 0) {
    try {
      const store = await loadEmbeddings(EMBEDDINGS_FILE);
      console.log(`RAG: ${store.records.length} размеченных примеров, top-${RAG_K} в каждый запрос`);
      ragEnabled = true;
    } catch {
      console.warn(`RAG отключён: не найден ${EMBEDDINGS_FILE}. Запустите 'npm run embed' сначала.`);
    }
  }

  const t0 = Date.now();
  const rows = await processInBatches(files, CONCURRENCY, ragEnabled);
  const dt = ((Date.now() - t0) / 1000).toFixed(1);

  await mkdir(dirname(OUTPUT_FILE), { recursive: true });
  writeXlsx(rows, OUTPUT_FILE);

  const errors = rows.filter((r) => r.Тег === 'ОШИБКА ПАРСИНГА').length;
  console.log(`Готово за ${dt}s. Строк: ${rows.length}, ошибок: ${errors}.`);
  console.log(`XLSX: ${OUTPUT_FILE}`);

  if (REFERENCE_FILE) {
    await runCompare(OUTPUT_FILE, REFERENCE_FILE, REPORT_FILE);
  } else {
    console.log('REFERENCE_FILE не задан — сверка пропущена. Запустите `npm run compare` отдельно.');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
