import { readFile } from 'node:fs/promises';
import { openai } from '@ai-sdk/openai';
import { embed } from 'ai';

export type EmbeddingRecord = { id: string; tag: string; text: string; embedding: number[] };
type Store = { model: string; records: EmbeddingRecord[] };

let cache: Store | null = null;

export async function loadEmbeddings(path: string): Promise<Store> {
  if (cache) return cache;
  const raw = await readFile(path, 'utf-8');
  cache = JSON.parse(raw) as Store;
  return cache;
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
function norm(a: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return Math.sqrt(s);
}
function cosine(a: number[], b: number[]): number {
  return dot(a, b) / (norm(a) * norm(b) + 1e-9);
}

export async function embedQuery(text: string, model: string): Promise<number[]> {
  const { embedding } = await embed({
    model: openai.embedding(model),
    value: text.slice(0, 6000),
  });
  return embedding;
}

export type Neighbor = { id: string; tag: string; text: string; score: number };

export function topK(
  store: Store,
  query: number[],
  k: number,
  excludeId?: string,
): Neighbor[] {
  const scored: Neighbor[] = [];
  for (const r of store.records) {
    if (excludeId && r.id === excludeId) continue;
    scored.push({ id: r.id, tag: r.tag, text: r.text, score: cosine(query, r.embedding) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

export function formatFewShot(neighbors: Neighbor[]): string {
  if (!neighbors.length) return '';
  const lines = ['<retrieved_examples>'];
  lines.push(
    'Похожие размеченные диалоги из эталона. Используй как ориентир для выбора тега в спорных случаях.',
  );
  for (let i = 0; i < neighbors.length; i++) {
    const n = neighbors[i];
    const snippet = n.text.slice(0, 1500).replace(/\s+/g, ' ').trim();
    lines.push(`\n--- Пример ${i + 1} (sim=${n.score.toFixed(2)}) ---`);
    lines.push(`Транскрипт: ${snippet}${n.text.length > 1500 ? '…' : ''}`);
    lines.push(`Правильный тег: ${n.tag}`);
  }
  lines.push('</retrieved_examples>');
  return lines.join('\n');
}
