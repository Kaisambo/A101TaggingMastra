// Сборка HTML-отчёта и конвертация в PDF.
// Порт n8n-узлов «Compile Report1» (markdown → HTML + фирменный CSS) и
// «Convert to PDF (PDFShift)1». PDF: локально (headless Chrome/Edge) с фолбэком на PDFShift.

import { spawn } from 'node:child_process';
import { writeFile, readFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export type ReportMeta = {
  client: string;
  periodStart: string;
  periodEnd: string;
  employee: string;
  reason1: string;
  reason2: string;
};

function esc(s: unknown): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Минимальный markdown → HTML (заголовки, таблицы, списки, параграфы, hr, inline).
// Перенесён вербатим из n8n-узла «Compile Report1».
export function mdToHtml(md: string): string {
  if (!md) return '';
  const lines = md.split('\n');
  const out: string[] = [];
  let i = 0;

  const inlineFmt = (s: string): string => {
    let x = esc(s);
    x = x.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    x = x.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    x = x.replace(/`([^`]+)`/g, '<code>$1</code>');
    return x;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      out.push('<hr>');
      i++;
      continue;
    }
    const h = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (h) {
      const lvl = h[1].length;
      out.push(`<h${lvl}>${inlineFmt(h[2])}</h${lvl}>`);
      i++;
      continue;
    }
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const next = (lines[i + 1] || '').trim();
      const isTable = /^\|[\s:|-]+\|$/.test(next);
      if (isTable) {
        const headerCells = trimmed.split('|').slice(1, -1).map((c) => c.trim());
        let html = '<table><thead><tr>';
        headerCells.forEach((c) => (html += `<th>${inlineFmt(c)}</th>`));
        html += '</tr></thead><tbody>';
        i += 2;
        while (i < lines.length) {
          const row = lines[i].trim();
          if (!row.startsWith('|') || !row.endsWith('|')) break;
          const cells = row.split('|').slice(1, -1).map((c) => c.trim());
          html += '<tr>';
          cells.forEach((c) => (html += `<td>${inlineFmt(c)}</td>`));
          html += '</tr>';
          i++;
        }
        html += '</tbody></table>';
        out.push(html);
        continue;
      }
    }
    if (/^[-•*]\s+/.test(trimmed) || /^—\s+/.test(trimmed)) {
      let html = '<ul>';
      while (i < lines.length) {
        const t = lines[i].trim();
        const m = t.match(/^(?:[-•*]|—)\s+(.+)$/);
        if (!m) break;
        html += `<li>${inlineFmt(m[1])}</li>`;
        i++;
      }
      html += '</ul>';
      out.push(html);
      continue;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      let html = '<ol>';
      while (i < lines.length) {
        const t = lines[i].trim();
        const m = t.match(/^\d+\.\s+(.+)$/);
        if (!m) break;
        html += `<li>${inlineFmt(m[1])}</li>`;
        i++;
      }
      html += '</ol>';
      out.push(html);
      continue;
    }
    const para = [trimmed];
    i++;
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|[-•*—]\s|\d+\.\s|\||---+$)/.test(lines[i].trim())) {
      para.push(lines[i].trim());
      i++;
    }
    out.push(`<p>${inlineFmt(para.join(' '))}</p>`);
  }
  return out.join('\n');
}

// Собирает полный HTML-документ отчёта (титульный блок + статистика + тело).
export function buildReportHtml(
  markdown: string,
  meta: ReportMeta,
  totalCalls: number,
  sourceFiles: number,
): string {
  const reportTitle = '📊 Общий аналитический отчёт по звонкам';
  const reportBodyHtml = mdToHtml(markdown);
  const currentDate = new Date().toLocaleDateString('ru-RU');
  const periodLabel =
    meta.periodStart || meta.periodEnd ? `${esc(meta.periodStart || '—')} — ${esc(meta.periodEnd || '—')}` : '—';
  const reasons = [meta.reason1, meta.reason2].filter((r) => r && r.trim());
  const reasonsLabel = reasons.join(', ');

  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>${esc(reportTitle)} — ${esc(meta.client || '')}</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: 'Inter', -apple-system, sans-serif; font-size: 11pt; line-height: 1.6; color: #1a1a2e; background: #fff; padding: 40px; max-width: 1100px; margin: 0 auto; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .title-page { text-align: center; padding: 40px 0 30px; border-bottom: 3px solid #0f3460; margin-bottom: 32px; }
    .title-page h1 { font-size: 26pt; color: #0f3460; margin-bottom: 10px; font-weight: 700; }
    .title-page .subtitle { font-size: 15pt; color: #16213e; margin-bottom: 16px; font-weight: 500; }
    .title-page p { font-size: 10.5pt; color: #555; margin: 3px 0; }
    .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin: 0 0 28px; }
    .stat-card { background: #f0f4ff; border-radius: 8px; padding: 14px; text-align: center; }
    .stat-card .number { font-size: 24pt; font-weight: 700; color: #0f3460; }
    .stat-card .label { font-size: 9pt; color: #666; margin-top: 4px; }
    .report-body h1 { font-size: 18pt; color: #0f3460; border-bottom: 2px solid #0f3460; padding-bottom: 8px; margin: 32px 0 14px; }
    .report-body h2 { font-size: 15pt; color: #0f3460; border-bottom: 1px solid #d0d7e2; padding-bottom: 6px; margin: 24px 0 12px; }
    .report-body h3 { font-size: 12.5pt; color: #16213e; margin: 18px 0 8px; }
    .report-body h4 { font-size: 11.5pt; color: #16213e; margin: 14px 0 6px; }
    .report-body p { margin: 8px 0; }
    .report-body ul, .report-body ol { margin: 8px 0 12px 22px; }
    .report-body li { margin: 3px 0; }
    .report-body strong { color: #0f3460; }
    .report-body code { background: #f4f4f6; padding: 1px 5px; border-radius: 3px; font-size: 95%; }
    .report-body hr { border: none; border-top: 1px dashed #c0c8d4; margin: 28px 0; }
    .report-body table { width: 100%; border-collapse: collapse; margin: 12px 0 18px; font-size: 10pt; }
    .report-body th { background: #0f3460; color: #fff; padding: 8px 10px; text-align: left; font-weight: 600; }
    .report-body td { padding: 7px 10px; border-bottom: 1px solid #e0e0e0; vertical-align: top; }
    .report-body tr:nth-child(even) td { background: #f8f9fa; }
    @media print { body { padding: 20px; max-width: none; } .title-page { page-break-after: always; } .report-body h1, .report-body h2 { page-break-after: avoid; } .report-body table { page-break-inside: avoid; } }
  </style>
</head>
<body>
  <div class="title-page">
    <h1>${esc(reportTitle)}</h1>
    <p class="subtitle">${esc(meta.client || 'Клиент')}</p>
    <p>📅 Период: ${periodLabel}</p>
    <p>👤 Тип: Общий отчёт${meta.employee && meta.employee !== 'Все сотрудники' ? ' · ' + esc(meta.employee) : ''}</p>
    ${reasonsLabel ? `<p>🔍 Причины анализа: ${esc(reasonsLabel)}</p>` : ''}
    <p>🗓️ Дата формирования: ${esc(currentDate)}</p>
  </div>

  <div class="stat-grid">
    <div class="stat-card"><div class="number">${totalCalls}</div><div class="label">Звонков в анализе</div></div>
    <div class="stat-card"><div class="number">${sourceFiles}</div><div class="label">Файлов обработано</div></div>
  </div>

  <div class="report-body">
${reportBodyHtml}
  </div>
</body>
</html>`;
}

// Конвертация HTML → PDF через PDFShift (https://pdfshift.io). Basic-auth: username
// «api», пароль — API-ключ. Бросает при не-2xx, чтобы вызвавший откатился на HTML.
export async function convertToPdf(html: string, apiKey: string): Promise<Buffer> {
  const resp = await fetch('https://api.pdfshift.io/v3/convert/pdf', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Basic ' + Buffer.from(`api:${apiKey}`).toString('base64'),
    },
    body: JSON.stringify({ source: html, format: 'A4', margin: '10mm', landscape: false, use_print: true }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`PDFShift ${resp.status}: ${body.slice(0, 200)}`);
  }
  return Buffer.from(await resp.arrayBuffer());
}

// Кандидаты на системный Chromium-браузер (порядок = приоритет). Можно переопределить
// через REPORT_BROWSER_PATH / CHROME_PATH.
function browserCandidates(): string[] {
  const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const local = process.env['LOCALAPPDATA'] ?? '';
  return [
    process.env.REPORT_BROWSER_PATH,
    process.env.CHROME_PATH,
    `${pf}\\Google\\Chrome\\Application\\chrome.exe`,
    `${pf86}\\Google\\Chrome\\Application\\chrome.exe`,
    local ? `${local}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
    `${pf}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${pf86}\\Microsoft\\Edge\\Application\\msedge.exe`,
    // POSIX (на случай не-Windows окружения)
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/microsoft-edge',
  ].filter((p): p is string => Boolean(p));
}

// Путь к установленному Chrome/Edge или null, если не найден.
export function findLocalBrowser(): string | null {
  for (const c of browserCandidates()) {
    if (existsSync(c)) return c;
  }
  return null;
}

// Локальная конвертация HTML → PDF через headless Chrome/Edge (--print-to-pdf).
// Без сетевых сервисов и без npm-зависимостей. Бросает при сбое — вызывающий откатывается.
export async function convertToPdfLocal(html: string, browserPath?: string): Promise<Buffer> {
  const browser = browserPath ?? findLocalBrowser();
  if (!browser) {
    throw new Error('Локальный браузер (Chrome/Edge) не найден. Укажите REPORT_BROWSER_PATH.');
  }
  const dir = await mkdtemp(join(tmpdir(), 'a101-pdf-'));
  const htmlPath = join(dir, 'report.html');
  const pdfPath = join(dir, 'report.pdf');
  await writeFile(htmlPath, html, 'utf-8');

  const args = [
    '--headless',
    '--disable-gpu',
    '--no-sandbox',
    '--no-pdf-header-footer',
    '--virtual-time-budget=10000', // дать прогрузиться веб-шрифтам/рендеру
    `--print-to-pdf=${pdfPath}`,
    pathToFileURL(htmlPath).href,
  ];

  try {
    await new Promise<void>((resolveP, rejectP) => {
      const proc = spawn(browser, args, { windowsHide: true });
      let stderr = '';
      proc.stderr.on('data', (d) => (stderr += d.toString()));
      proc.on('error', rejectP);
      proc.on('exit', (code) => {
        // Chrome иногда возвращает ненулевой код, но PDF создаёт — проверяем по файлу.
        if (existsSync(pdfPath)) resolveP();
        else rejectP(new Error(`Браузер вышел с кодом ${code}: ${stderr.slice(0, 200)}`));
      });
    });
    return await readFile(pdfPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
