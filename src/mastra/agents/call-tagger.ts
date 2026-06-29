import { Agent } from '@mastra/core/agent';
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';
import { SYSTEM_PROMPT } from '../prompts/system.js';

export const ALLOWED_TAGS = [
  'Недозвон',
  'Отдел гарантии',
  'Управляющая компания',
  'Заселение',
  'Жалоба на сотрудника',
  'Перевод',
  'Ошибочный звонок',
  'Центральный офис (ЦО)',
  'ППО',
  'Отдел оформления',
  'Перенос встречи',
  'Маршрут в офис продаж',
  'Этап сделки',
  'Нецелевой брокер',
  'Жалоба',
  'Отказ от коммуникации',
  'Зем. участок',
  'Аренда',
  'Нежилье',
  'Лот/Офис',
  'Машиноместа',
  'Кладовая (НХП/МКТ)',
  'Уступка',
  'Квартиры',
] as const;

export const tagSchema = z.object({
  analysis: z
    .string()
    .describe(
      'Краткий пошаговый разбор (200-500 символов): 1) роль звонящего (брокер/купивший/частное лицо), 2) источник (lidgen/AUTO_CALLBACK/open_line/direct), 3) тема и итог звонка, 4) применимое правило из дерева. Заполняется ПЕРЕД выбором тега.',
    ),
  selectedTag: z.enum(ALLOWED_TAGS).describe('Краткое название выбранного тега'),
  selectedTagDesc: z.string().describe('Подробное описание причины выбора тега (1-2 предложения)'),
});

export type TagResult = z.infer<typeof tagSchema>;

export const callTagger = new Agent({
  id: 'call-tagger',
  name: 'A101 Call Tagger',
  instructions: SYSTEM_PROMPT,
  model: openai(process.env.MODEL?.replace(/^openai\//, '') ?? 'gpt-5-mini'),
});
