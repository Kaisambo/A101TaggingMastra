import 'dotenv/config';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { join, basename, extname, dirname, resolve } from 'node:path';
import { openai } from '@ai-sdk/openai';
import { embedMany } from 'ai';
import XLSX from 'xlsx';

const INPUT_DIRS = (process.env.INPUT_DIR ?? './input')
  .split(/[;,]/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => resolve(s));
const REFERENCE_FILE = resolve(process.env.REFERENCE_FILE ?? '');
const EMBEDDINGS_FILE = resolve(process.env.EMBEDDINGS_FILE ?? './output/embeddings.json');
const EMBED_MODEL = process.env.EMBED_MODEL ?? 'text-embedding-3-small';
const SKIP_NAMES = new Set(['combined_dialogs.txt', 'combine_dialogs.py']);
const MAX_CHARS = 6000;

type LabelMap = Map<string, string>;
type EmbeddingRecord = { id: string; tag: string; text: string; embedding: number[] };

function fileId(name: string): string {
  return basename(name).replace(/(\.(txt|json))+$/i, '');
}

function loadReference(path: string): LabelMap {
  const wb = XLSX.readFile(path);
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
  const map: LabelMap = new Map();
  for (const r of rows) {
    const id = String(r['ID звонка'] ?? r['id'] ?? '').trim();
    const tag = String(r['Тег'] ?? r['tag'] ?? '').trim();
    if (id && tag) map.set(id, tag);
  }
  return map;
}

async function listFiles(dirs: string[]): Promise<string[]> {
  const all: string[] = [];
  const seen = new Set<string>();
  for (const d of dirs) {
    const entries = await readdir(d, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (SKIP_NAMES.has(e.name)) continue;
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
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY не задан');
    process.exit(1);
  }
  if (!REFERENCE_FILE) {
    console.error('REFERENCE_FILE не задан в .env');
    process.exit(1);
  }

  const labels = loadReference(REFERENCE_FILE);
  console.log(`Эталон: ${labels.size} строк`);

  const files = await listFiles(INPUT_DIRS);
  console.log(`Файлов в INPUT_DIR: ${files.length}`);

  const docs: { id: string; tag: string; text: string }[] = [];
  for (const f of files) {
    const id = fileId(f);
    const tag = labels.get(id);
    if (!tag) continue;
    const text = (await readFile(f, 'utf-8')).slice(0, MAX_CHARS);
    docs.push({ id, tag, text });
  }
  console.log(`С размеченными тегами: ${docs.length}`);

  console.log(`Эмбеддинги через ${EMBED_MODEL}...`);
  const BATCH = 100;
  const records: EmbeddingRecord[] = [];
  for (let i = 0; i < docs.length; i += BATCH) {
    const batch = docs.slice(i, i + BATCH);
    const { embeddings } = await embedMany({
      model: openai.embedding(EMBED_MODEL),
      values: batch.map((d) => d.text),
    });
    for (let j = 0; j < batch.length; j++) {
      records.push({ id: batch[j].id, tag: batch[j].tag, text: batch[j].text, embedding: embeddings[j] });
    }
    console.log(`  ${Math.min(i + BATCH, docs.length)}/${docs.length}`);
  }

  await mkdir(dirname(EMBEDDINGS_FILE), { recursive: true });
  await writeFile(EMBEDDINGS_FILE, JSON.stringify({ model: EMBED_MODEL, records }, null, 0), 'utf-8');
  console.log(`Сохранено: ${EMBEDDINGS_FILE} (${records.length} векторов)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
