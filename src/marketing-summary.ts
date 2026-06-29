import XLSX from 'xlsx';
import { resolve } from 'node:path';

// Быстрая агрегатная сводка по результату маркетингового извлечения (XLSX → распределения).
// Запуск: tsx src/marketing-summary.ts <путь_к_xlsx>

const FIELDS = [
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

// Заглушки = тема не выявлена менеджером / клиент не определился / отказ.
const STUBS = new Set([
  'Менеджер не задал вопрос',
  'Не определился',
  'Отказ от ответа',
  'Неопределенный',
  'Не готов ждать',
  'Отказ',
  'Нет',
]);

// Поля, где значение может быть списком через ", " — считаем по компонентам.
const MULTI = new Set(['ЖК', 'Тип отделки', 'Количество комнат']);

function tally(rows: Record<string, unknown>[], field: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) {
    const raw = String(r[field] ?? '').trim();
    if (raw === '') continue;
    const parts = MULTI.has(field) ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [raw];
    for (const p of parts) m.set(p, (m.get(p) ?? 0) + 1);
  }
  return m;
}

function sortDesc(m: Map<string, number>): [string, number][] {
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'));
}

function main() {
  const file = resolve(process.argv[2] ?? './output/marketing_50.xlsx');
  const wb = XLSX.readFile(file);
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws);
  console.log(`Файл: ${file}`);
  console.log(`Строк: ${rows.length}\n`);

  for (const field of FIELDS) {
    const m = tally(rows, field);
    const sorted = sortDesc(m);
    // Доля заглушек (по строкам, не по компонентам).
    let stub = 0;
    for (const r of rows) {
      const raw = String(r[field] ?? '').trim();
      if (field === 'Доп. информация') {
        if (raw === '' || raw === 'Нет') stub++;
      } else if (STUBS.has(raw)) stub++;
    }
    const pct = rows.length ? ((stub * 100) / rows.length).toFixed(0) : '0';
    console.log(`### ${field}  (заглушки/пусто: ${stub}/${rows.length} = ${pct}%)`);
    if (field === 'Доп. информация') {
      const filled = rows.length - stub;
      console.log(`    заполнено содержательно: ${filled}/${rows.length}`);
    } else {
      for (const [val, n] of sorted) console.log(`    ${String(n).padStart(2)}  ${val}`);
    }
    console.log('');
  }
}

main();
