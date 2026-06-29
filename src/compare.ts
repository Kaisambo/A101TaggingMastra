import 'dotenv/config';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import XLSX from 'xlsx';

export type Row = {
  id: string;
  tag: string;
  desc?: string;
};

export type Mismatch = {
  id: string;
  expected: string;
  got: string;
  gotDesc?: string;
};

export type PerTagStats = {
  tag: string;
  support: number;
  predicted: number;
  truePositive: number;
  falseNegative: number;
  falsePositive: number;
  precision: number;
  recall: number;
  f1: number;
};

export type ComparisonReport = {
  total: number;
  matched: number;
  mismatched: number;
  missingInPredicted: string[];
  extraInPredicted: string[];
  accuracy: number;
  perTag: PerTagStats[];
  confusion: Record<string, Record<string, number>>;
  mismatches: Mismatch[];
};

const ID_KEYS = ['ID звонка', 'id', 'ID', 'call_id'];
const TAG_KEYS = ['Тег', 'tag', 'Tag'];
const DESC_KEYS = ['Описание тега', 'desc', 'description', 'Описание'];

function pick(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  }
  return undefined;
}

export function loadXlsx(path: string): Row[] {
  const wb = XLSX.readFile(path);
  const ws = wb.Sheets[wb.SheetNames[0]];
  const json = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
  return json
    .map((r) => {
      const id = pick(r, ID_KEYS);
      const tag = pick(r, TAG_KEYS);
      const desc = pick(r, DESC_KEYS);
      if (!id || !tag) return null;
      return { id, tag, desc };
    })
    .filter((r): r is Row => r !== null);
}

// Эталон содержит неканоничные/усечённые написания тегов. Модель (z.enum) всегда
// выдаёт канон, поэтому нормализуем ОБЕ стороны к каноническому имени из allowed_tags,
// чтобы орфографические расхождения не считались содержательными ошибками.
const TAG_ALIASES: Record<string, string> = {
  'машиноместо': 'Машиноместа',
  'машино-место': 'Машиноместа',
  'нецелевой': 'Нецелевой брокер',
  'нецелевой брокер r1': 'Нецелевой брокер',
  'отдел заселения': 'Заселение',
  'маршрут в офис': 'Маршрут в офис продаж',
  'кладовая': 'Кладовая (НХП/МКТ)',
  'кладовая нхп': 'Кладовая (НХП/МКТ)',
  'кладовая (нхп)': 'Кладовая (НХП/МКТ)',
  'нхп/мкт': 'Кладовая (НХП/МКТ)',
};

export function normalizeTag(tag: string): string {
  const key = tag.trim().toLowerCase().replace(/ё/g, 'е');
  return TAG_ALIASES[key] ?? tag.trim();
}

export function compare(predicted: Row[], reference: Row[]): ComparisonReport {
  predicted = predicted.map((r) => ({ ...r, tag: normalizeTag(r.tag) }));
  reference = reference.map((r) => ({ ...r, tag: normalizeTag(r.tag) }));
  const predMap = new Map(predicted.map((r) => [r.id, r]));
  const refMap = new Map(reference.map((r) => [r.id, r]));

  const missingInPredicted: string[] = [];
  const extraInPredicted: string[] = [];
  for (const id of refMap.keys()) if (!predMap.has(id)) missingInPredicted.push(id);
  for (const id of predMap.keys()) if (!refMap.has(id)) extraInPredicted.push(id);

  const sharedIds = [...refMap.keys()].filter((id) => predMap.has(id));

  const mismatches: Mismatch[] = [];
  const confusion: Record<string, Record<string, number>> = {};
  const tagCounts = new Map<string, { tp: number; fn: number; fp: number; support: number; predicted: number }>();

  const bump = (tag: string) => {
    if (!tagCounts.has(tag)) tagCounts.set(tag, { tp: 0, fn: 0, fp: 0, support: 0, predicted: 0 });
    return tagCounts.get(tag)!;
  };

  let matched = 0;
  for (const id of sharedIds) {
    const ref = refMap.get(id)!;
    const got = predMap.get(id)!;
    bump(ref.tag).support++;
    bump(got.tag).predicted++;

    if (!confusion[ref.tag]) confusion[ref.tag] = {};
    confusion[ref.tag][got.tag] = (confusion[ref.tag][got.tag] ?? 0) + 1;

    if (ref.tag === got.tag) {
      matched++;
      bump(ref.tag).tp++;
    } else {
      bump(ref.tag).fn++;
      bump(got.tag).fp++;
      mismatches.push({ id, expected: ref.tag, got: got.tag, gotDesc: got.desc });
    }
  }

  const perTag: PerTagStats[] = [...tagCounts.entries()]
    .map(([tag, c]) => {
      const precision = c.tp + c.fp === 0 ? 0 : c.tp / (c.tp + c.fp);
      const recall = c.tp + c.fn === 0 ? 0 : c.tp / (c.tp + c.fn);
      const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
      return {
        tag,
        support: c.support,
        predicted: c.predicted,
        truePositive: c.tp,
        falseNegative: c.fn,
        falsePositive: c.fp,
        precision,
        recall,
        f1,
      };
    })
    .sort((a, b) => b.support - a.support);

  return {
    total: sharedIds.length,
    matched,
    mismatched: sharedIds.length - matched,
    missingInPredicted,
    extraInPredicted,
    accuracy: sharedIds.length === 0 ? 0 : matched / sharedIds.length,
    perTag,
    confusion,
    mismatches,
  };
}

function pad(s: string, n: number) {
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}
function padL(s: string, n: number) {
  return s.length >= n ? s.slice(0, n) : ' '.repeat(n - s.length) + s;
}
function pct(x: number) {
  return (x * 100).toFixed(1) + '%';
}

export function printReport(r: ComparisonReport) {
  console.log('');
  console.log('=== СВЕРКА С ЭТАЛОНОМ ===');
  console.log(`Сопоставлено по ID: ${r.total}`);
  console.log(`Совпало:            ${r.matched}`);
  console.log(`Не совпало:         ${r.mismatched}`);
  console.log(`Accuracy:           ${pct(r.accuracy)}`);
  if (r.missingInPredicted.length)
    console.log(`Нет в predicted (${r.missingInPredicted.length}): ${r.missingInPredicted.slice(0, 5).join(', ')}${r.missingInPredicted.length > 5 ? '…' : ''}`);
  if (r.extraInPredicted.length)
    console.log(`Лишние в predicted (${r.extraInPredicted.length}): ${r.extraInPredicted.slice(0, 5).join(', ')}${r.extraInPredicted.length > 5 ? '…' : ''}`);

  console.log('');
  console.log('--- По тегам (support↓) ---');
  console.log(`${pad('Тег', 26)} ${padL('sup', 5)} ${padL('TP', 5)} ${padL('FN', 5)} ${padL('FP', 5)} ${padL('P', 7)} ${padL('R', 7)} ${padL('F1', 7)}`);
  for (const t of r.perTag) {
    console.log(
      `${pad(t.tag, 26)} ${padL(String(t.support), 5)} ${padL(String(t.truePositive), 5)} ${padL(String(t.falseNegative), 5)} ${padL(String(t.falsePositive), 5)} ${padL(pct(t.precision), 7)} ${padL(pct(t.recall), 7)} ${padL(pct(t.f1), 7)}`,
    );
  }

  console.log('');
  console.log('--- Confusion (expected → got: count) ---');
  for (const expected of Object.keys(r.confusion).sort()) {
    const row = r.confusion[expected];
    const parts = Object.entries(row)
      .sort((a, b) => b[1] - a[1])
      .map(([got, n]) => `${got}=${n}`);
    console.log(`  ${expected}: ${parts.join(', ')}`);
  }

  if (r.mismatches.length) {
    console.log('');
    console.log(`--- Несовпадения (первые 20 из ${r.mismatches.length}) ---`);
    for (const m of r.mismatches.slice(0, 20)) {
      console.log(`  ${m.id}: ожидалось «${m.expected}», получено «${m.got}»`);
    }
  }
}

export async function writeReport(r: ComparisonReport, path: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(r, null, 2), 'utf-8');
}

export async function runCompare(predictedPath: string, referencePath: string, reportPath: string) {
  const predicted = loadXlsx(predictedPath);
  const reference = loadXlsx(referencePath);
  const report = compare(predicted, reference);
  printReport(report);
  await writeReport(report, reportPath);
  console.log(`\nJSON-сводка: ${reportPath}`);
  return report;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1].endsWith('compare.ts') || process.argv[1].endsWith('compare.js')) {
  const predicted = resolve(process.argv[2] ?? process.env.OUTPUT_FILE ?? './output/A101_Тегирование_звонков.xlsx');
  const reference = resolve(process.argv[3] ?? process.env.REFERENCE_FILE ?? './reference/reference.xlsx');
  const reportPath = resolve(process.env.REPORT_FILE ?? './output/comparison.json');
  runCompare(predicted, reference, reportPath).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
