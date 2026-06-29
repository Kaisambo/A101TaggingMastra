import 'dotenv/config';
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, basename, extname, resolve } from 'node:path';
import { reportExtractor, type ExtractResult } from './mastra/agents/report-extractor.js';
import { reportFinal } from './mastra/agents/report-final.js';
import { parseExtract, mergeChunks } from './report-merge.js';
import { buildReportHtml, convertToPdf, convertToPdfLocal, findLocalBrowser, type ReportMeta } from './report-html.js';

// Порт ветки general пайплайна «Аналитический отчёт по звонкам (v5 — map-reduce)».
// Источник — локальная папка .txt (каждый файл = звонок), как в остальном проекте.
// Поток: read → chunk → MAP (extract по чанкам) → REDUCE (merge) → final report → HTML/PDF.

const INPUT_DIRS = (process.env.REPORT_INPUT_DIR ?? process.env.INPUT_DIR ?? './input')
  .split(/[;,]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => resolve(s));
const OUTPUT_DIR = resolve(process.env.REPORT_OUTPUT_DIR ?? './output');
const CHUNK_SIZE = Math.max(1, Number(process.env.REPORT_CHUNK_SIZE ?? 20));
const CONCURRENCY = Math.max(1, Number(process.env.REPORT_CONCURRENCY ?? process.env.CONCURRENCY ?? 4));
const PDFSHIFT_API_KEY = process.env.PDFSHIFT_API_KEY?.trim() || '';

// Метаданные отчёта (для general employee обычно «Все сотрудники»).
const CLIENT = process.env.REPORT_CLIENT ?? '';
const PERIOD_START = process.env.REPORT_PERIOD_START ?? '';
const PERIOD_END = process.env.REPORT_PERIOD_END ?? '';
const EMPLOYEE = (process.env.REPORT_EMPLOYEE ?? '').trim() || 'Все сотрудники';
const REASON1 = (process.env.REPORT_REASON1 ?? '').trim();
const REASON2 = (process.env.REPORT_REASON2 ?? '').trim();

const SKIP_NAMES = new Set(['combined_dialogs.txt', 'combine_dialogs.py']);

// Аккумулятор токенов по всем LLM-вызовам (как в marketing.ts).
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

async function readCalls(files: string[]): Promise<Array<{ id: string; text: string }>> {
  const calls: Array<{ id: string; text: string }> = [];
  for (const f of files) {
    const id = basename(f).replace(/(\.(txt|json))+$/i, '');
    const text = (await readFile(f, 'utf-8')).trim();
    if (text) calls.push({ id, text });
  }
  return calls;
}

// Группирует звонки по CHUNK_SIZE и собирает текст чанка со сквозной нумерацией
// (формат «Звонок #N | ID: …»), как в n8n Chunk Parser.
function buildChunks(calls: Array<{ id: string; text: string }>, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < calls.length; i += size) {
    const slice = calls.slice(i, i + size);
    const text = slice.map((c, j) => `Звонок #${i + j + 1} | ID: ${c.id}\n\n${c.text}`).join('\n\n---\n\n');
    chunks.push(text);
  }
  return chunks;
}

// MAP-фаза: worker-pool по чанкам. Каждый чанк → extract-агент → JSON (или null).
async function mapChunks(chunks: string[], focusBlock: string, limit: number): Promise<Array<ExtractResult | null>> {
  const results: Array<ExtractResult | null> = new Array(chunks.length);
  let cursor = 0;
  async function worker(wid: number) {
    while (true) {
      const idx = cursor++;
      if (idx >= chunks.length) return;
      console.log(`[w${wid}] extract chunk ${idx + 1}/${chunks.length}`);
      try {
        const resp = await reportExtractor.generate(`${focusBlock}${chunks[idx]}`);
        accUsage(resp);
        const parsed = parseExtract(resp.text ?? '');
        if (!parsed) console.warn(`  ⚠ chunk ${idx + 1}: ответ не распарсился в JSON — пропущен`);
        results[idx] = parsed;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`  ⚠ chunk ${idx + 1}: ${msg.slice(0, 140)}`);
        results[idx] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, chunks.length) }, (_, i) => worker(i + 1)));
  return results;
}

const safeName = (s: string) => String(s || '').replace(/[^\wа-яА-ЯёЁ\-]/g, '_').slice(0, 60);

function printUsage() {
  const u = usageTotals;
  const uncachedPrompt = u.promptTokens - u.cachedPromptTokens;
  console.log(
    `\n=== Токены (LLM-вызовов: ${u.calls}) ===\n` +
      `Prompt:      ${u.promptTokens.toLocaleString()} (cached ${u.cachedPromptTokens.toLocaleString()} = ${(u.promptTokens ? (u.cachedPromptTokens * 100) / u.promptTokens : 0).toFixed(0)}%, uncached ${uncachedPrompt.toLocaleString()})\n` +
      `Completion:  ${u.completionTokens.toLocaleString()} (в т.ч. reasoning ${u.reasoningTokens.toLocaleString()})\n` +
      `Всего:       ${(u.promptTokens + u.completionTokens).toLocaleString()}`,
  );
}

async function main() {
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY не задан. Скопируйте .env.example в .env.');
    process.exit(1);
  }

  const reasons = [REASON1, REASON2].filter((r) => r && r.trim());
  const focusBlock = reasons.length ? `<focus>${reasons.join(', ')}</focus>\n\n` : '';

  console.log(`Input:  ${INPUT_DIRS.join(' ; ')}`);
  console.log(`Output: ${OUTPUT_DIR}`);
  console.log(`Model:  extract=${process.env.REPORT_EXTRACT_MODEL ?? process.env.REPORT_MODEL ?? 'gpt-5-mini'}, final=${process.env.REPORT_MODEL ?? 'gpt-5-mini'}`);
  console.log(`Chunk size: ${CHUNK_SIZE}, concurrency: ${CONCURRENCY}`);
  console.log(`Фокус: ${reasons.length ? reasons.join(', ') : '(не задан — общий разбор)'}`);

  const files = await listAllFiles(INPUT_DIRS);
  if (files.length === 0) {
    console.warn('В INPUT_DIR не найдено .txt файлов.');
    return;
  }
  const calls = await readCalls(files);
  if (calls.length === 0) {
    console.warn('Файлы найдены, но все пустые.');
    return;
  }
  const chunks = buildChunks(calls, CHUNK_SIZE);
  console.log(`Звонков: ${calls.length}, чанков по ${CHUNK_SIZE}: ${chunks.length}`);

  const t0 = Date.now();

  // MAP → REDUCE
  const mapped = await mapChunks(chunks, focusBlock, CONCURRENCY);
  const parsed = mapped.filter((x): x is ExtractResult => x !== null);
  if (parsed.length === 0) {
    throw new Error('Ни один чанк не вернул валидный JSON. Проверьте ответы extract-агента и модель.');
  }
  const merged = mergeChunks(parsed);

  // FINAL отчёт (markdown)
  const focusLine = reasons.length ? `ФОКУС ОТЧЁТА: ${reasons.join(', ')}.\n\n` : '';
  const mergedData = JSON.stringify(merged, null, 2);
  const finalMsg =
    `${focusLine}Агрегированные данные по всему массиву (${merged.totalCalls} звонков):\n\n` +
    `${mergedData}\n\nНапиши полный отчёт. Все проценты от ${merged.totalCalls}.`;
  const finalResp = await reportFinal.generate(finalMsg);
  accUsage(finalResp);
  const markdown = (finalResp.text ?? '').trim();
  if (!markdown) throw new Error('Final-агент вернул пустой отчёт.');

  // COMPILE → HTML (+ PDF)
  const meta: ReportMeta = {
    client: CLIENT,
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    employee: EMPLOYEE,
    reason1: REASON1,
    reason2: REASON2,
  };
  const html = buildReportHtml(markdown, meta, merged.totalCalls, calls.length);

  await mkdir(OUTPUT_DIR, { recursive: true });
  const base = ['Отчёт_Общий', CLIENT, PERIOD_START, PERIOD_END].map(safeName).filter(Boolean).join('_') || 'Отчёт_Общий';
  const htmlPath = resolve(OUTPUT_DIR, `${base}.html`);
  await writeFile(htmlPath, html, 'utf-8');
  console.log(`HTML: ${htmlPath}`);

  // PDF: приоритет локальной генерации (headless Chrome/Edge) → фолбэк PDFShift → только HTML.
  const pdfPath = resolve(OUTPUT_DIR, `${base}.pdf`);
  const localBrowser = findLocalBrowser();
  let pdfDone = false;
  if (localBrowser) {
    try {
      const pdf = await convertToPdfLocal(html, localBrowser);
      await writeFile(pdfPath, pdf);
      console.log(`PDF:  ${pdfPath}  (локально: ${basename(localBrowser)})`);
      pdfDone = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`⚠️ Локальный PDF не сгенерирован (${msg}).`);
    }
  }
  if (!pdfDone && PDFSHIFT_API_KEY) {
    try {
      const pdf = await convertToPdf(html, PDFSHIFT_API_KEY);
      await writeFile(pdfPath, pdf);
      console.log(`PDF:  ${pdfPath}  (PDFShift)`);
      pdfDone = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`⚠️ PDFShift не сработал (${msg}).`);
    }
  }
  if (!pdfDone) {
    console.log(
      localBrowser || PDFSHIFT_API_KEY
        ? 'PDF не сгенерирован — сохранён только HTML.'
        : 'Локальный браузер не найден и PDFSHIFT_API_KEY не задан — сохранён только HTML.',
    );
  }

  const dt = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nГотово за ${dt}s. Звонков: ${calls.length}, чанков: ${chunks.length}, распарсено: ${parsed.length}/${chunks.length}.`);
  printUsage();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
