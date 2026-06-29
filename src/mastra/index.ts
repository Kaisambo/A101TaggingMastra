import { Mastra } from '@mastra/core';
import { callTagger } from './agents/call-tagger.js';
import { marketingExtractor } from './agents/marketing-extractor.js';
import { reportExtractor } from './agents/report-extractor.js';
import { reportFinal } from './agents/report-final.js';

export const mastra = new Mastra({
  agents: { callTagger, marketingExtractor, reportExtractor, reportFinal },
});
