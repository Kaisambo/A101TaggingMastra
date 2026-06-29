import { Agent } from '@mastra/core/agent';
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';
import { REPORT_EXTRACT_SYSTEM_PROMPT } from '../prompts/report-extract-system.js';

// Статистика по одному возражению в рамках чанка.
const objectionStat = z.object({
  count: z.number().default(0),
  weak: z.number().default(0),
});

// Вопрос менеджера с оценкой влияния.
const managerQuestion = z.object({
  count: z.number().default(0),
  impact: z.string().default(''),
});

// Разбор одной причины (фокус reason1/reason2).
const reasonStat = z.object({
  mentions: z.number().default(0),
  relatedObjections: z.array(z.string()).default([]),
  relatedQuestions: z.array(z.string()).default([]),
  clientPhrases: z.array(z.string()).default([]),
  managerReaction: z.string().default(''),
  quality: z.string().default(''),
});

// Схема результата MAP-фазы по одному чанку.
//
// ВНИМАНИЕ: в отличие от call-tagger / marketing-extractor, эта схема НЕ передаётся в
// agent.generate({ output }). Ключи operators/objections/clientQuestions/closingTypes/
// managerQuestions/reasonAnalysis динамические (z.record), а OpenAI structured output в
// strict-режиме не поддерживает open-ended объекты. Поэтому extract-агент возвращает
// текст (как в оригинальном n8n-узле), мы парсим JSON вручную и валидируем этой схемой
// (.safeParse) — см. parseExtract в ../../report-merge.ts.
export const extractSchema = z.object({
  totalCalls: z.number().default(0),
  avgLength: z.number().default(0),
  minLength: z.number().default(0),
  maxLength: z.number().default(0),
  operators: z.record(z.string(), z.number()).default({}),
  objections: z.record(z.string(), objectionStat).default({}),
  clientQuestions: z.record(z.string(), z.number()).default({}),
  closingTypes: z.record(z.string(), z.number()).default({}),
  stageErrors: z.record(z.string(), z.number()).default({}),
  lossPoints: z.array(z.string()).default([]),
  clientTypes: z.array(z.string()).default([]),
  strongSides: z.array(z.string()).default([]),
  weakSides: z.array(z.string()).default([]),
  managerQuestions: z.record(z.string(), managerQuestion).default({}),
  reasonAnalysis: z.record(z.string(), reasonStat).default({}),
});

export type ExtractResult = z.infer<typeof extractSchema>;

export const reportExtractor = new Agent({
  name: 'A101 Report Extractor',
  instructions: REPORT_EXTRACT_SYSTEM_PROMPT,
  model: openai(
    process.env.REPORT_EXTRACT_MODEL?.replace(/^openai\//, '') ??
      process.env.REPORT_MODEL?.replace(/^openai\//, '') ??
      'gpt-5-mini',
  ),
});
