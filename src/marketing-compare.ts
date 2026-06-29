import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import XLSX from 'xlsx';

/**
 * TS-порт ExcelCompareAll.java.
 * Нормализованное сравнение эталона и результата по 10 маркетинговым столбцам:
 *  - TEXT: совпадение после нормализации;
 *  - SET (ЖК/комнаты/отделка): сравнение как множества (порядок не важен);
 *  - NUMERIC (площадь): допуск ±0.5 → SOFT;
 *  - QUARTER (сроки): сравнение (квартал, год); формат не важен;
 *  - BUDGET: равное число при разном квалификаторе "до/от" → SOFT;
 *  - FREETEXT (доп. информация): исключена из метрики.
 * В процент ошибок попадают только MISMATCH (SOFT зачитывается как совпадение).
 */

type ColType = 'TEXT' | 'SET' | 'NUMERIC' | 'QUARTER' | 'BUDGET' | 'FREETEXT';
type Cmp = 'MATCH' | 'SOFT' | 'MISMATCH';

const COL_TYPE: Record<string, ColType> = {
  'источник рекламы': 'TEXT',
  'жк': 'SET',
  'количество комнат': 'SET',
  'площадь': 'NUMERIC',
  'сроки сдачи': 'QUARTER',
  'тип отделки': 'SET',
  'тип оплаты': 'TEXT',
  'сегмент': 'TEXT',
  'бюджет клиента': 'BUDGET',
  'доп. информация': 'FREETEXT',
};

const SQUARE_TOLERANCE = 0.5;
const QUALIFIERS = new Set([
  'до', 'от', 'около', 'примерно', 'приблизительно', 'порядка', 'более', 'менее', 'свыше',
]);
const NUMBER = /\d+(?:[.,]\d+)?/;
const QUARTER_Q = /([1-4])\s*кв/;
const QUARTER_Y = /(20\d\d)/;
const ID_COLUMN = 0;

function norm(s: string | undefined): string {
  if (s == null) return '';
  let r = s.replace(/ /g, ' ').trim().toLowerCase().replace(/ё/g, 'е');
  r = r.replace(/\s+/g, ' ').trim();
  r = r.replace('семья с детьми до 18 лет', 'семья с детьми');
  r = r.replace('неопределенный', 'не определился');
  return r;
}

function toSet(s: string): Set<string> {
  const set = new Set<string>();
  for (const part of norm(s).split(',')) {
    const p = part.trim();
    if (p) set.add(p);
  }
  return set;
}

function hasDigit(s: string): boolean {
  return /\d/.test(s);
}

function extractNumber(s: string): number | null {
  const m = s.match(NUMBER);
  if (!m) return null;
  const v = Number(m[0].replace(',', '.'));
  return Number.isNaN(v) ? null : v;
}

function hasQualifier(s: string): boolean {
  if (s.includes('~')) return true;
  for (const token of s.split(/[\s.,]+/)) {
    if (QUALIFIERS.has(token)) return true;
  }
  return false;
}

function parseQuarter(s: string): [number, number] | null {
  const mq = s.match(QUARTER_Q);
  const my = s.match(QUARTER_Y);
  if (mq && my) return [Number(mq[1]), Number(my[1])];
  return null;
}

function setEq(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function cmpText(e: string, a: string): Cmp {
  return norm(e) === norm(a) ? 'MATCH' : 'MISMATCH';
}
function cmpSet(e: string, a: string): Cmp {
  return setEq(toSet(e), toSet(a)) ? 'MATCH' : 'MISMATCH';
}
function cmpNumeric(e: string, a: string): Cmp {
  const ne = norm(e), na = norm(a);
  const de = hasDigit(ne), da = hasDigit(na);
  if (de && da) {
    const xe = extractNumber(ne), xa = extractNumber(na);
    if (xe == null || xa == null) return ne === na ? 'MATCH' : 'MISMATCH';
    if (xe === xa) return 'MATCH';
    return Math.abs(xe - xa) <= SQUARE_TOLERANCE ? 'SOFT' : 'MISMATCH';
  }
  if (!de && !da) return ne === na ? 'MATCH' : 'MISMATCH';
  return 'MISMATCH';
}
function cmpQuarter(e: string, a: string): Cmp {
  const ne = norm(e), na = norm(a);
  const qe = parseQuarter(ne), qa = parseQuarter(na);
  if (qe && qa) return qe[0] === qa[0] && qe[1] === qa[1] ? 'MATCH' : 'MISMATCH';
  if (!qe && !qa) return ne === na ? 'MATCH' : 'MISMATCH';
  return 'MISMATCH';
}
function cmpBudget(e: string, a: string): Cmp {
  const ne = norm(e), na = norm(a);
  const de = hasDigit(ne), da = hasDigit(na);
  if (de && da) {
    const xe = extractNumber(ne), xa = extractNumber(na);
    if (xe == null || xa == null) return ne === na ? 'MATCH' : 'MISMATCH';
    if (xe !== xa) return 'MISMATCH';
    return hasQualifier(ne) === hasQualifier(na) ? 'MATCH' : 'SOFT';
  }
  if (!de && !da) return ne === na ? 'MATCH' : 'MISMATCH';
  return 'MISMATCH';
}
function compareValue(type: ColType, e: string, a: string): Cmp {
  switch (type) {
    case 'SET': return cmpSet(e, a);
    case 'NUMERIC': return cmpNumeric(e, a);
    case 'QUARTER': return cmpQuarter(e, a);
    case 'BUDGET': return cmpBudget(e, a);
    default: return cmpText(e, a);
  }
}

type Table = { header: string[]; rows: Map<string, string[]> };

export function readTable(path: string): Table {
  const wb = XLSX.readFile(path);
  const ws = wb.Sheets[wb.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, defval: '', raw: false });
  const header = (matrix[0] ?? []).map((h) => String(h).trim());
  const rows = new Map<string, string[]>();
  for (let i = 1; i < matrix.length; i++) {
    const row = (matrix[i] ?? []).map((c) => String(c ?? '').trim());
    const id = (row[ID_COLUMN] ?? '').trim();
    if (!id) continue;
    rows.set(id, row);
  }
  return { header, rows };
}

export type MarketingReport = {
  commonRows: number;
  onlyInEtalon: number;
  onlyInActual: string[];
  perColumn: Record<string, { match: number; soft: number; mismatch: number; errPct: number }>;
  realDiffs: string[];
  softDiffs: string[];
  totalCells: number;
  totalMismatch: number;
  totalSoft: number;
  normErrorPct: number;
  normAccuracyPct: number;
};

export function compareMarketing(pathEtalon: string, pathActual: string): MarketingReport {
  const etalon = readTable(pathEtalon);
  const actual = readTable(pathActual);

  const actualIdx = new Map<string, number>();
  actual.header.forEach((h, c) => actualIdx.set(norm(h), c));

  const stats: Record<string, [number, number, number]> = {};
  const realDiffs: string[] = [];
  const softDiffs: string[] = [];
  let commonRows = 0, onlyInEtalon = 0;

  for (const [id, rowE] of etalon.rows) {
    const rowA = actual.rows.get(id);
    if (!rowA) { onlyInEtalon++; continue; }
    commonRows++;

    for (let col = 0; col < etalon.header.length; col++) {
      if (col === ID_COLUMN) continue;
      const name = etalon.header[col];
      const type = COL_TYPE[norm(name)];
      if (!type || type === 'FREETEXT') continue;

      const ve = rowE[col] ?? '';
      const ac = actualIdx.get(norm(name));
      const va = ac == null ? '' : (rowA[ac] ?? '');

      const r = compareValue(type, ve, va);
      const s = (stats[name] ??= [0, 0, 0]);
      if (r === 'MATCH') s[0]++;
      else if (r === 'SOFT') { s[1]++; softDiffs.push(fmt(id, name, ve, va)); }
      else { s[2]++; realDiffs.push(fmt(id, name, ve, va)); }
    }
  }

  const onlyInActual: string[] = [];
  for (const id of actual.rows.keys()) if (!etalon.rows.has(id)) onlyInActual.push(id);

  const perColumn: MarketingReport['perColumn'] = {};
  let totalMismatch = 0, totalCells = 0, totalSoft = 0;
  for (let col = 0; col < etalon.header.length; col++) {
    if (col === ID_COLUMN) continue;
    const name = etalon.header[col];
    const type = COL_TYPE[norm(name)];
    if (!type || type === 'FREETEXT') continue;
    const s = stats[name] ?? [0, 0, 0];
    const cells = s[0] + s[1] + s[2];
    const errPct = cells === 0 ? 0 : (s[2] * 100) / cells;
    perColumn[name] = { match: s[0] + s[1], soft: s[1], mismatch: s[2], errPct };
    totalMismatch += s[2];
    totalSoft += s[1];
    totalCells += cells;
  }

  const normErrorPct = totalCells === 0 ? 0 : (totalMismatch * 100) / totalCells;
  return {
    commonRows, onlyInEtalon, onlyInActual,
    perColumn, realDiffs, softDiffs,
    totalCells, totalMismatch, totalSoft,
    normErrorPct, normAccuracyPct: 100 - normErrorPct,
  };
}

function fmt(id: string, col: string, ve: string, va: string): string {
  return `ID=${id} | столбец '${col}' | эталон='${ve}' | переданная='${va}'`;
}

export function printMarketingReport(r: MarketingReport) {
  console.log(`\n=== Реальные расхождения (после нормализации): ${r.realDiffs.length} ===`);
  for (const s of r.realDiffs) console.log(s);
  console.log(`\n=== Мягкие расхождения (формат/квалификатор/округление — НЕ ошибка): ${r.softDiffs.length} ===`);
  for (const s of r.softDiffs) console.log(s);

  console.log('\n=== Процент по столбцам (нормализовано; "Доп. информация" исключена) ===');
  for (const [name, s] of Object.entries(r.perColumn)) {
    console.log(
      `${name}: ошибок ${s.errPct.toFixed(2)}%  (совпало ${s.match}, из них мягких ${s.soft}; ошибок ${s.mismatch})`,
    );
  }

  console.log('\n=== Итого ===');
  console.log(`Строк сопоставлено по общим id: ${r.commonRows}`);
  console.log(`Только в эталоне:               ${r.onlyInEtalon}`);
  console.log(`Только в переданной таблице:    ${r.onlyInActual.length}${r.onlyInActual.length ? ' ' + r.onlyInActual.join(', ') : ''}`);
  console.log(
    `Нормализованный, без "Доп. информации" (${r.totalCells} ячеек): ошибок ${r.normErrorPct.toFixed(2)}%, совпадений ${r.normAccuracyPct.toFixed(2)}%`,
  );
  console.log(`  в т.ч. мягких расхождений (зачтены как совпадения): ${r.totalSoft}`);
}

export async function runMarketingCompare(pathEtalon: string, pathActual: string, reportPath?: string) {
  console.log(`Эталон:     ${resolve(pathEtalon)}`);
  console.log(`Переданная: ${resolve(pathActual)}`);
  const report = compareMarketing(pathEtalon, pathActual);
  printMarketingReport(report);
  if (reportPath) {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf-8');
    console.log(`\nJSON-сводка: ${reportPath}`);
  }
  return report;
}

const isMain = process.argv[1] && /marketing-compare\.(ts|js)$/.test(process.argv[1]);
if (isMain) {
  const etalon = resolve(process.argv[2] ?? process.env.MARKETING_REFERENCE_FILE ?? './reference/сверка_маркетинг.xlsx');
  const actual = resolve(process.argv[3] ?? process.env.MARKETING_OUTPUT_FILE ?? './output/A101_Маркетинговая_информация.xlsx');
  const reportPath = resolve(process.env.MARKETING_REPORT_FILE ?? './output/marketing-comparison.json');
  runMarketingCompare(etalon, actual, reportPath).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
