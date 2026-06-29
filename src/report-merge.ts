import { extractSchema, type ExtractResult } from './mastra/agents/report-extractor.js';

// Итог REDUCE-фазы: агрегаты по всему массиву звонков.
export type MergedData = {
  totalCalls: number;
  avgLength: number;
  minLength: number;
  maxLength: number;
  operators: Record<string, number>;
  objections: Record<string, { count: number; weak: number }>;
  clientQuestions: Record<string, number>;
  closingTypes: Record<string, number>;
  stageErrors: Record<string, number>;
  lossPoints: string[];
  clientTypes: string[];
  strongSides: string[];
  weakSides: string[];
  managerQuestions: Record<string, { count: number; impact: string }>;
  reasonAnalysis: Record<
    string,
    {
      mentions: number;
      relatedObjections: string[];
      relatedQuestions: string[];
      clientPhrases: string[];
      managerReaction: string;
      quality: string;
    }
  >;
};

// Вытаскивает JSON-объект из ответа модели: снимает ```json-обёртки и берёт срез от
// первой «{» до последней «}». Затем валидирует схемой extractSchema. Возвращает null,
// если фрагмент не распарсился (чанк пропускается, как try/catch в оригинальном n8n).
export function parseExtract(text: string): ExtractResult | null {
  const stripped = text
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;

  let obj: unknown;
  try {
    obj = JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return null;
  }
  const res = extractSchema.safeParse(obj);
  return res.success ? res.data : null;
}

// Порт n8n-узла «Merge Chunk Data»: суммирует счётчики, взвешенно усредняет длины,
// дедуплицирует списки, склеивает reasonAnalysis по причинам.
export function mergeChunks(parsed: ExtractResult[]): MergedData {
  const merged: MergedData = {
    totalCalls: 0,
    avgLength: 0,
    minLength: 0,
    maxLength: 0,
    operators: {},
    objections: {},
    clientQuestions: {},
    closingTypes: {},
    stageErrors: {},
    lossPoints: [],
    clientTypes: [],
    strongSides: [],
    weakSides: [],
    managerQuestions: {},
    reasonAnalysis: {},
  };
  const lengths: Array<{ avg: number; min: number; max: number; n: number }> = [];

  const mergeObj = (t: Record<string, number>, s: Record<string, number>) => {
    for (const [k, v] of Object.entries(s ?? {})) t[k] = (t[k] ?? 0) + v;
  };

  for (const p of parsed) {
    merged.totalCalls += p.totalCalls ?? 0;
    if (p.avgLength) lengths.push({ avg: p.avgLength, min: p.minLength, max: p.maxLength, n: p.totalCalls });

    mergeObj(merged.operators, p.operators);
    mergeObj(merged.clientQuestions, p.clientQuestions);
    mergeObj(merged.closingTypes, p.closingTypes);
    mergeObj(merged.stageErrors, p.stageErrors);

    for (const [k, v] of Object.entries(p.objections ?? {})) {
      if (!merged.objections[k]) merged.objections[k] = { count: 0, weak: 0 };
      merged.objections[k].count += v.count ?? 0;
      merged.objections[k].weak += v.weak ?? 0;
    }

    merged.lossPoints.push(...(p.lossPoints ?? []));
    merged.clientTypes.push(...(p.clientTypes ?? []));
    merged.strongSides.push(...(p.strongSides ?? []));
    merged.weakSides.push(...(p.weakSides ?? []));

    for (const [k, v] of Object.entries(p.managerQuestions ?? {})) {
      if (!merged.managerQuestions[k]) merged.managerQuestions[k] = { count: 0, impact: v.impact };
      merged.managerQuestions[k].count += v.count ?? 0;
    }

    for (const [k, v] of Object.entries(p.reasonAnalysis ?? {})) {
      if (!merged.reasonAnalysis[k]) {
        merged.reasonAnalysis[k] = {
          mentions: 0,
          relatedObjections: [],
          relatedQuestions: [],
          clientPhrases: [],
          managerReaction: '',
          quality: '',
        };
      }
      const r = merged.reasonAnalysis[k];
      r.mentions += v.mentions ?? 0;
      r.relatedObjections.push(...(v.relatedObjections ?? []));
      r.relatedQuestions.push(...(v.relatedQuestions ?? []));
      r.clientPhrases.push(...(v.clientPhrases ?? []));
      if (v.managerReaction) r.managerReaction = v.managerReaction;
      if (v.quality) r.quality = v.quality;
    }
  }

  let gMin = Infinity;
  let gMax = 0;
  let tLen = 0;
  let tN = 0;
  for (const l of lengths) {
    tLen += l.avg * l.n;
    tN += l.n;
    if (l.min < gMin) gMin = l.min;
    if (l.max > gMax) gMax = l.max;
  }
  merged.avgLength = tN > 0 ? Math.round(tLen / tN) : 0;
  merged.minLength = gMin === Infinity ? 0 : gMin;
  merged.maxLength = gMax;

  merged.lossPoints = [...new Set(merged.lossPoints)];
  merged.clientTypes = [...new Set(merged.clientTypes)];
  merged.strongSides = [...new Set(merged.strongSides)];
  merged.weakSides = [...new Set(merged.weakSides)];

  return merged;
}
