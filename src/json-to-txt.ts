import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, basename, resolve } from 'node:path';

// Конвертер сырых транскриптов (S3 transcription.json) → .txt в формате пайплайна A101.
// Поддерживает два варианта входа:
//   1) обёртка { date?, project?, operator?, client?, segments: [...] }
//   2) голый массив сегментов [ {...}, ... ] (метаданных нет → шапка опускается)
// Реплика → строка "[begin_time:end_time] role: text" (мс), порядок сегментов сохраняется.
// Шапка собирается из присутствующих метаполей в порядке: Проект, Дата, Оператор, Клиент.

type Segment = {
  id?: number;
  role?: string;
  text?: string;
  begin_time?: number;
  end_time?: number;
};

type Wrapped = {
  project?: string | number;
  date?: string;
  operator?: string;
  client?: string;
  segments?: Segment[];
};

// Поля шапки в порядке эталона. null/пустые — пропускаются.
function buildHeader(o: Wrapped): string {
  const lines: string[] = [];
  const push = (label: string, v: unknown) => {
    if (v != null && String(v).trim() !== '') lines.push(`${label}: ${String(v).trim()}`);
  };
  push('Проект', o.project);
  push('Дата', o.date);
  push('Оператор', o.operator);
  push('Клиент', o.client);
  return lines.join('\n');
}

// Реплики могут лежать под разными ключами обёртки: segments | dialog | transcription | messages.
const SEGMENT_KEYS = ['segments', 'dialog', 'transcription', 'messages'] as const;

function segmentsOf(parsed: unknown): Segment[] {
  if (Array.isArray(parsed)) return parsed as Segment[];
  if (parsed && typeof parsed === 'object') {
    const o = parsed as Record<string, unknown>;
    for (const key of SEGMENT_KEYS) {
      if (Array.isArray(o[key])) return o[key] as Segment[];
    }
  }
  return [];
}

function formatLine(s: Segment): string {
  const b = s.begin_time ?? 0;
  const e = s.end_time ?? 0;
  const role = (s.role ?? '').trim();
  // Внутренние переносы/множественные пробелы схлопываем — реплика всегда одной строкой.
  const text = (s.text ?? '').replace(/\s+/g, ' ').trim();
  return `[${b}:${e}] ${role}: ${text}`;
}

// Маппинг id→дата из CSV (строки «id,дата»). Дата идёт в шапку, переопределяя поле date из JSON.
async function loadDates(path: string): Promise<Map<string, string>> {
  const raw = await readFile(path, 'utf-8');
  const m = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const idx = t.indexOf(',');
    if (idx < 0) continue;
    const id = t.slice(0, idx).trim().replace(/\.(json|txt)$/i, '');
    const date = t.slice(idx + 1).trim();
    if (id && date) m.set(id, date);
  }
  return m;
}

async function main() {
  // Флаги: --no-header (без шапки), --dates=<csv> (id→дата в шапку, переопределяет JSON).
  const argv = process.argv.slice(2);
  const noHeader = argv.includes('--no-header');
  const datesArg = argv.find((a) => a.startsWith('--dates='));
  const datesPath = datesArg ? datesArg.slice('--dates='.length) : '';
  const positional = argv.filter((a) => !a.startsWith('--'));
  const inDir = resolve(positional[0] ?? './wrapped');
  const outDir = resolve(positional[1] ?? './txt');
  await mkdir(outDir, { recursive: true });

  const dateMap = datesPath ? await loadDates(resolve(datesPath)) : null;
  if (dateMap) console.log(`Даты из ${datesPath}: ${dateMap.size} записей`);

  const entries = (await readdir(inDir)).filter((n) => n.toLowerCase().endsWith('.json'));
  if (entries.length === 0) {
    console.warn(`Не найдено .json в ${inDir}`);
    return;
  }

  let ok = 0;
  let empty = 0;
  let noDate = 0;
  for (const name of entries) {
    const raw = await readFile(join(inDir, name), 'utf-8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.error(`✗ ${name}: невалидный JSON (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    const id = basename(name).replace(/\.json$/i, '');
    const meta: Wrapped = Array.isArray(parsed) ? {} : (parsed as Wrapped);
    // Дата из маппинга имеет приоритет над полем date в JSON.
    if (dateMap) {
      if (dateMap.has(id)) meta.date = dateMap.get(id);
      else if (!noHeader) { noDate++; console.warn(`  ⚠ ${id}: нет даты в маппинге`); }
    }
    const segs = segmentsOf(parsed);
    if (segs.length === 0) empty++;

    const header = noHeader ? '' : buildHeader(meta);
    const body = segs.map(formatLine).join('\n');
    const content = (header ? `${header}\n\n` : '') + body + '\n';

    await writeFile(join(outDir, `${id}.txt`), content, 'utf-8');
    ok++;
  }

  console.log(`Конвертировано: ${ok} файлов → ${outDir}`);
  if (empty) console.log(`⚠ Файлов без segments (пустое тело): ${empty}`);
  if (noDate) console.log(`⚠ Файлов без даты в маппинге: ${noDate}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
