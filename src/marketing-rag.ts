import { readFile } from 'node:fs/promises';
import { openai } from '@ai-sdk/openai';
import { embed } from 'ai';

export type MktRecord = { id: string; fields: Record<string, string>; text: string; embedding: number[] };
type Store = { model: string; records: MktRecord[] };

let cache: Store | null = null;

export async function loadMktEmbeddings(path: string): Promise<Store> {
  if (cache) return cache;
  cache = JSON.parse(await readFile(path, 'utf-8')) as Store;
  return cache;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9);
}

export async function embedQuery(text: string, model: string): Promise<number[]> {
  const { embedding } = await embed({ model: openai.embedding(model), value: text.slice(0, 6000) });
  return embedding;
}

export function topK(store: Store, query: number[], k: number, excludeId?: string): MktRecord[] {
  return store.records
    .filter((r) => r.id !== excludeId)
    .map((r) => ({ r, score: cosine(query, r.embedding) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((x) => x.r);
}

export function formatFewShot(neighbors: MktRecord[]): string {
  if (!neighbors.length) return '';
  const lines = ['<retrieved_examples>'];
  lines.push('Похожие РАЗМЕЧЕННЫЕ ЭТАЛОНОМ диалоги. Ориентир для тонких полей (Сроки сдачи, ЖК, Сегмент, Тип отделки). Не копируй слепо — применяй правила к текущему диалогу.');

  // Подсветка распределения СЕГМЕНТА у соседей — самое сложное поле.
  const segCounts = new Map<string, number>();
  for (const n of neighbors) {
    const seg = n.fields['Сегмент'] ?? '';
    if (seg) segCounts.set(seg, (segCounts.get(seg) ?? 0) + 1);
  }
  if (segCounts.size) {
    const dist = [...segCounts.entries()].sort((a, b) => b[1] - a[1]).map(([s, c]) => `${s}×${c}`).join(', ');
    lines.push(`\nСЕГМЕНТ у похожих диалогов: ${dist}. Используй как подсказку конвенции эталона для поля "Сегмент" (особенно граница Неопределенный/Проживание без детей/Семья с детьми).`);
  }

  neighbors.forEach((n, i) => {
    const snippet = n.text.slice(0, 1200).replace(/\s+/g, ' ').trim();
    lines.push(`\n--- Пример ${i + 1} ---`);
    lines.push(`Транскрипт: ${snippet}${n.text.length > 1200 ? '…' : ''}`);
    lines.push('Эталонные значения:');
    for (const [k, v] of Object.entries(n.fields)) lines.push(`  ${k}: ${v}`);
  });
  lines.push('</retrieved_examples>');
  return lines.join('\n');
}
