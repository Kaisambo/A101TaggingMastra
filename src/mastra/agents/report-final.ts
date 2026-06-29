import { Agent } from '@mastra/core/agent';
import { openai } from '@ai-sdk/openai';
import { REPORT_FINAL_SYSTEM_PROMPT } from '../prompts/report-final-system.js';

// Финальный агент (REDUCE → markdown-отчёт). Выход — свободный markdown, поэтому
// structuredOutput здесь не применяется: вызываем generate() и берём .text.
export const reportFinal = new Agent({
  name: 'A101 Report Final',
  instructions: REPORT_FINAL_SYSTEM_PROMPT,
  model: openai(process.env.REPORT_MODEL?.replace(/^openai\//, '') ?? 'gpt-5-mini'),
});
