import 'dotenv/config';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { join, basename, extname, dirname, resolve } from 'node:path';
import { openai } from '@ai-sdk/openai';
import { embedMany } from 'ai';
import XLSX from 'xlsx';

const INPUT_DIRS = (process.env.MARKETING_INPUT_DIR ?? process.env.INPUT_DIR ?? './input')
  .split(/[;,]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => resolve(s));
const REFERENCE_FILE = resolve(process.env.MARKETING_REFERENCE_FILE ?? '');
const EMBEDDINGS_FILE = resolve(process.env.MARKETING_EMBEDDINGS_FILE ?? './output/marketing-embeddings.json');
const EMBED_MODEL = process.env.EMBED_MODEL ?? 'text-embedding-3-small';
const SKIP_NAMES = new Set(['combined_dialogs.txt', 'combine_dialogs.py']);
const MAX_CHARS = 6000;

const FIELD_COLS = [
  'Источник рекламы', 'ЖК', 'Количество комнат', 'Площадь', 'Сроки сдачи',
  'Тип отделки', 'Тип оплаты', 'Сегмент', 'Бюджет клиента', 'Доп. информация',
] as const;

function fileId(name: string): string {
  return basename(name).replace(/(\.(txt|json))+$/i, '');
}

function loadReference(path: string): Map<string, Record<string, string>> {
  const wb = XLSX.readFile(path);
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
  const map = new Map<string, Record<string, string>>();
  for (const r of rows) {
    const id = String(r['ID звонка'] ?? r['id'] ?? '').trim();
    if (!id) continue;
    const fields: Record<string, string> = {};
    for (const c of FIELD_COLS) fields[c] = String(r[c] ?? '').trim();
    map.set(id, fields);
  }
  return map;
}

async function listFiles(dirs: string[]): Promise<string[]> {
  const all: string[] = [];
  const seen = new Set<string>();
  for (const d of dirs) {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (!e.isFile() || SKIP_NAMES.has(e.name)) continue;
      const ext = extname(e.name).toLowerCase();
      if (ext !== '' && ext !== '.txt') continue;
      const id = fileId(e.name);
      if (seen.has(id)) continue;
      seen.add(id);
      all.push(join(d, e.name));
    }
  }
  return all;
}

async function main() {
  if (!process.env.OPENAI_API_KEY) { console.error('OPENAI_API_KEY не задан'); process.exit(1); }
  if (!REFERENCE_FILE) { console.error('MARKETING_REFERENCE_FILE не задан'); process.exit(1); }

  const labels = loadReference(REFERENCE_FILE);
  console.log(`Эталон: ${labels.size} строк`);
  const files = await listFiles(INPUT_DIRS);

  const docs: { id: string; fields: Record<string, string>; text: string }[] = [];
  for (const f of files) {
    const id = fileId(f);
    const fields = labels.get(id);
    if (!fields) continue;
    const text = (await readFile(f, 'utf-8')).slice(0, MAX_CHARS);
    docs.push({ id, fields, text });
  }
  console.log(`С размеченными эталоном: ${docs.length}`);

  const records: { id: string; fields: Record<string, string>; text: string; embedding: number[] }[] = [];
  const BATCH = 100;
  for (let i = 0; i < docs.length; i += BATCH) {
    const batch = docs.slice(i, i + BATCH);
    const { embeddings } = await embedMany({
      model: openai.embedding(EMBED_MODEL),
      values: batch.map((d) => d.text),
    });
    batch.forEach((d, j) => records.push({ ...d, embedding: embeddings[j] }));
    console.log(`  ${Math.min(i + BATCH, docs.length)}/${docs.length}`);
  }

  await mkdir(dirname(EMBEDDINGS_FILE), { recursive: true });
  await writeFile(EMBEDDINGS_FILE, JSON.stringify({ model: EMBED_MODEL, records }), 'utf-8');
  console.log(`Сохранено: ${EMBEDDINGS_FILE} (${records.length} векторов)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
