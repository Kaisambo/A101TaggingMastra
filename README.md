# A101 — Тегирование звонков (Mastra)

Порт n8n-пайплайна `A101 — Тегирование звонков (с Redis-кэшем)` на [Mastra](https://mastra.ai/docs).

## Отличия от оригинала

| n8n | Эта реализация |
|-----|----------------|
| 4 параллельных шарда (AI Agent / AI Agent1/2/3) | 1 агент + worker-pool с настраиваемым `CONCURRENCY` |
| Google Drive (`fileFolder` → `download`) | Локальная папка `INPUT_DIR` (по умолчанию `./input`) |
| Redis-кэш транскриптов | Не используется (читаем с диска напрямую) |
| `OpenAI Chat Model` (`gpt-5.2`) + JSON Schema | Mastra `Agent` + `structuredOutput` через zod (`gpt-5-mini`) |
| `convertToFile` XLSX | `xlsx` npm-пакет |

Системный промпт (`<allowed_tags>`, `<decision_tree>`, примеры и пр.) перенесён вербатим — см. `src/mastra/prompts/system.ts`.

## Установка

```bash
cd a101-tagging-mastra
npm install
cp .env.example .env
# отредактируйте .env: OPENAI_API_KEY=sk-...
```

## Использование

1. Сложите `.txt` файлы транскриптов в `./input` (имя файла = `ID звонка`).
2. Запустите:

```bash
npm start
```

3. Результат: `./output/A101_Тегирование_звонков.xlsx` (лист `Результаты`, колонки `ID звонка | Тег | Описание тега`).

## Сверка с эталоном

Положите эталонный XLSX (колонки `ID звонка`, `Тег`) и пропишите путь в `.env`:

```
REFERENCE_FILE=./reference/reference.xlsx
```

После `npm start` сверка запустится автоматически. В консоли выводятся:
- общий **accuracy**, число совпадений/расхождений,
- по каждому тегу: `support`, `TP/FN/FP`, `precision`, `recall`, `F1`,
- **confusion**: для каждого ожидаемого тега — на какие теги модель его «спутала»,
- первые 20 несовпадений (ID, ожидалось/получено).

Машиночитаемая сводка пишется в `REPORT_FILE` (по умолчанию `./output/comparison.json`) — туда же попадает полный список `mismatches` с описанием от агента, которое можно скормить отдельной LLM для предложений правок промта.

Запустить сверку без перетегирования (по уже сохранённому XLSX):

```bash
npm run compare
# или явно:
npm run compare -- ./output/A101_Тегирование_звонков.xlsx ./reference/reference.xlsx
```

## Второй пайплайн — извлечение маркетинговой информации

Порт n8n `A101 — Извлечение маркетинговой информации (CoT)`. Извлекает 10 полей
из диалога: Источник рекламы, ЖК, Количество комнат, Площадь, Сроки сдачи,
Тип отделки, Тип оплаты, Сегмент, Бюджет клиента, Доп. информация.

- Промт: CoT-ветка (`<work>` через поле `work` в zod-схеме) + override-блоки
  `parser-report-fix` — [marketing-system.ts](src/mastra/prompts/marketing-system.ts).
- Модель: `MARKETING_MODEL` (по умолчанию `gpt-5-mini`).
- Парсер-сверка: TS-порт `ExcelCompareAll.java` — нормализованное сравнение
  (SET для ЖК/комнат/отделки, ±0.5 для площади, квартал+год для сроков, мягкий
  квалификатор «до/от» для бюджета; «Доп. информация» исключена из метрики).

```bash
# извлечение (+ авто-сверка, если задан MARKETING_REFERENCE_FILE)
npm run marketing

# сверка отдельно: npm run marketing-compare -- <эталон.xlsx> <результат.xlsx>
npm run marketing-compare
```

Переменные: `MARKETING_INPUT_DIR` (или общий `INPUT_DIR`), `MARKETING_MODEL`,
`MARKETING_OUTPUT_FILE`, `MARKETING_REFERENCE_FILE`, `MARKETING_REPORT_FILE`,
`MARKETING_RAG_K`, `MARKETING_SC_RUNS`, `MARKETING_CONCURRENCY`, `MARKETING_EMBEDDINGS_FILE`.

### Зафиксированный продакшн-конфиг (маркетинг)
- `MARKETING_MODEL=gpt-5`
- `MARKETING_RAG_K=5` (RAG включён, эмбеддинги: `npm run marketing-embed`)
- `MARKETING_SC_RUNS=1` (self-consistency выкл — не окупается, см. ниже)
- `MARKETING_CONCURRENCY=6`

Результат: **общая точность ~86%** (нормализованно), Сегмент ~79%. Стоимость
~$1.4 / прогон (~795K токенов, 78% prompt cached), usage печатается в конце прогона.
Правила сегмента приведены в соответствие ТЗ (школьно-садовый сигнал = «Семья с детьми»;
«Неопределенный» = отказ/не ответил; «Менеджер не задал вопрос» = тема не затрагивалась).

Заметки по экспериментам:
- **Self-consistency (SC×3)** даёт ~+1 п.п. ценой ×3 вызовов — не окупается, оставлено выкл.
  Инфраструктура two-tier (SC только по шумным полям) сохранена: поднять `MARKETING_SC_RUNS`.
- **RAG**: помогает gpt-5 (на gpt-5-mini вредил — копирование меток соседей).
- **Reasoning-токены gpt-5 (~5K/вызов)** — главная статья расхода; вход дёшев за счёт кэша.

## Третий пайплайн — аналитический отчёт по звонкам

Порт ветки `general` n8n-пайплайна «Аналитический отчёт по звонкам (v5 — map-reduce)».
Map-reduce по всему массиву звонков: агрегаты по возражениям/этапам/закрытиям → сводный
markdown-отчёт с фокусом на причинах отказа → фирменный HTML (+ PDF).

- **MAP** — `report-extractor` ([report-extract-system.ts](src/mastra/prompts/report-extract-system.ts)):
  по чанку из `REPORT_CHUNK_SIZE` звонков извлекает JSON-агрегаты (`objections`, `closingTypes`,
  `stageErrors`, `weakSides`/`strongSides`, `managerQuestions`, `reasonAnalysis`). Ключи
  динамические, поэтому structured-output здесь не применяется — агент отдаёт текст, а
  [report-merge.ts](src/report-merge.ts) парсит JSON и валидирует zod-схемой.
- **REDUCE** — `mergeChunks` ([report-merge.ts](src/report-merge.ts)): суммирует счётчики,
  взвешенно усредняет длины, дедуплицирует списки, склеивает `reasonAnalysis` по причинам.
- **FINAL** — `report-final` ([report-final-system.ts](src/mastra/prompts/report-final-system.ts)):
  сводный разбор (7 блоков), проценты строго от `totalCalls`; блок «ДЕТАЛЬНО по причинам»
  включается только при заданном фокусе.
- **COMPILE** — [report-html.ts](src/report-html.ts): markdown → HTML (порт CSS из n8n) →
  PDF через PDFShift, если задан `PDFSHIFT_API_KEY` (иначе сохраняется только HTML).

> Исправление бага оригинала: в n8n extract-узел принудительно отдавал `reasonAnalysis: {}`,
> из-за чего блок «ДЕТАЛЬНО по причинам» строился на пустых данных. Здесь при заданном фокусе
> (`REPORT_REASON1`/`REPORT_REASON2`) extract заполняет `reasonAnalysis` по каждой причине.

```bash
# фокус на причинах отказа (идёт и в MAP-извлечение, и в финальный отчёт)
REPORT_REASON1=дорого REPORT_REASON2="далеко от метро" npm run report
```

Результат: `output/Отчёт_Общий_<клиент>_<период>.html` (и `.pdf`, если задан ключ PDFShift).

**Настройка промтов под клиента (А101, фидбэк со встречи 13.05.2026):**
- отчёт **короткий и конкретный** — без «воды» и риторики без цифр (каждый тезис = цифра / дословная фраза / действие);
- причины отказа, вопросы клиентов и типы закрытия **кластеризуются** в канонический список (без почти-дубликатов вроде «дорого» vs «не подходит по бюджету»);
- **мусорные имена операторов** (служебные фразы) отбрасываются;
- запрос клиента **ниже минимальной цены ЖК ≠ ошибка менеджера** (ограничение продукта).

Структура финального отчёта: Главное → Данные массива → Оценка работы + сильные/слабые →
Причины отказа от встречи → Отработка возражений по этапам → Детально по фокусным причинам →
Три приоритета. Промты: [report-extract-system.ts](src/mastra/prompts/report-extract-system.ts),
[report-final-system.ts](src/mastra/prompts/report-final-system.ts).

Отличия от n8n: вход — локальная папка `.txt` (вместо Google Sheets); HTTP-webhook и доставка
в Telegram не переносятся; метаданные (клиент, период, причины) — через `.env`. Архитектура —
TS-оркестратор + Mastra-агенты (как остальные порты), а не Mastra Workflow.

## Переменные окружения

| Переменная | По умолчанию | Назначение |
|------------|--------------|------------|
| `OPENAI_API_KEY` | — | Ключ OpenAI (обязателен) |
| `INPUT_DIR` | `./input` | Папка с `.txt` транскриптами |
| `OUTPUT_FILE` | `./output/A101_Тегирование_звонков.xlsx` | Путь к итоговому XLSX |
| `MODEL` | `openai/gpt-5-mini` | Модель Mastra-агента |
| `CONCURRENCY` | `4` | Сколько файлов обрабатывать параллельно |
| `REFERENCE_FILE` | — | XLSX-эталон. Если задан — авто-сверка после прогона |
| `REPORT_FILE` | `./output/comparison.json` | Куда писать JSON-сводку сверки (тегирование) |

Для команды `npm run report` (аналитический отчёт по звонкам):

| Переменная | По умолчанию | Назначение |
|------------|--------------|------------|
| `REPORT_INPUT_DIR` | `INPUT_DIR` или `./input` | Папка с `.txt` транскриптами (звонок = файл) |
| `REPORT_OUTPUT_DIR` | `./output` | Куда писать `.html`/`.pdf` отчёт |
| `REPORT_MODEL` | `openai/gpt-5-mini` | Модель обеих фаз (MAP + final) |
| `REPORT_EXTRACT_MODEL` | = `REPORT_MODEL` | Отдельная модель MAP-фазы (опц.) |
| `REPORT_CHUNK_SIZE` | `20` | Звонков в одном extract-чанке |
| `REPORT_CONCURRENCY` | `CONCURRENCY` или `4` | Параллельных extract-вызовов |
| `REPORT_CLIENT`, `REPORT_PERIOD_START`, `REPORT_PERIOD_END`, `REPORT_EMPLOYEE` | — | Шапка отчёта |
| `REPORT_REASON1`, `REPORT_REASON2` | — | Фокус разбора (причины отказа); пусто = общий |
| `PDFSHIFT_API_KEY` | — | Ключ PDFShift. Без него сохраняется только HTML |

## Структура

```
src/
  index.ts                       # entry-point тегирования: scan → batch → xlsx
  report.ts                      # entry-point отчёта: scan → chunk → MAP → REDUCE → final → HTML/PDF
  report-merge.ts                # REDUCE: парсинг+валидация JSON чанков, mergeChunks
  report-html.ts                 # markdown → HTML (+ PDF через PDFShift)
  mastra/
    index.ts                     # Mastra instance (агенты регистрируются здесь)
    agents/call-tagger.ts        # Agent + zod-схема ответа
    agents/report-extractor.ts   # MAP-агент + zod-валидатор агрегатов
    agents/report-final.ts       # FINAL-агент (markdown-отчёт)
    prompts/system.ts            # Системный промпт тегирования (~5k строк)
    prompts/report-extract-system.ts  # Промт MAP-фазы
    prompts/report-final-system.ts    # Промт финального отчёта
```
