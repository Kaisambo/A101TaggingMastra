import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { convertToPdfLocal, findLocalBrowser } from './report-html.js';

// Конвертация готового HTML-отчёта → PDF локально (headless Chrome/Edge), без LLM-прогона.
// Запуск: tsx src/html-to-pdf.ts <input.html> [output.pdf]

async function main() {
  if (!process.argv[2]) {
    console.error('Использование: tsx src/html-to-pdf.ts <input.html> [output.pdf]');
    process.exit(1);
  }
  const inPath = resolve(process.argv[2]);
  const outPath = resolve(process.argv[3] ?? inPath.replace(/\.html?$/i, '.pdf'));

  const browser = findLocalBrowser();
  if (!browser) {
    console.error('Локальный браузер (Chrome/Edge) не найден. Укажите REPORT_BROWSER_PATH или CHROME_PATH.');
    process.exit(1);
  }

  const html = await readFile(inPath, 'utf-8');
  const pdf = await convertToPdfLocal(html, browser);
  await writeFile(outPath, pdf);
  console.log(`PDF: ${outPath}`);
  console.log(`Браузер: ${browser}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
