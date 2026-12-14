import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'node:crypto';
import {
  LIST_ESSENCE_CHARS,
  LAYER_LABELS,
  addVerbatim,
  appendCold,
  appendLong,
  cleanCause,
  cleanKind,
  cleanLabel,
  cleanTags,
  cleanAliases,
  clampWeight,
  cleanFormulatedBy,
  contentStems,
  sameWord,
  recordKey,
  registerHits,
  relabel,
  removeVerbatim,
  sweepStaleLayers,
  upsert,
  type ArchiveFile,
  type ColdRecord,
  type Layer,
  type LongRecord,
  type MemoryRecord,
  type VerbatimRecord,
} from './store.ts';
// Схема файлов: формат, номер версии, миграции по шагам (см. schema.ts).
import {
  MemoryFileError,
  archiveFile,
  coreFile,
  longFile,
  readArchiveFile,
  readCoreFile,
  readLongFile,
} from './schema.ts';
// Правило нумерации: блок дословных — граница, ниже которой живут рабочие номера.
import { VERBATIM_ID_BASE } from './ids.ts';
// Метод поиска — заменяемый файл; по умолчанию лексический (см. search-lexical.ts).
import {
  SEARCH_ORDER_DEFAULT,
  LOOSE_RELEVANCE,
  search,
  searchByLabel,
  searchLayersMany,
  type SearchHit,
} from './search-lexical.ts';
// Отсев и вердикт — механизм, от метода не зависят (см. verdict.ts).
import { KEY_HIT, closesBySense, keyCoverage, semanticEvidence } from './verdict.ts';

export const name = 'dsh-local-memory';
export const inject = ['tools', 'systemPrompt'];

export const Config = z.object({
  /** Каталог данных памяти: если задан, все файлы берутся от него. */
  dataDir: z.string().optional(),
  memoryPath: z.string().optional(),
  longTermPath: z.string().optional(),
  archivePath: z.string().optional(),
  personaPath: z.string().optional(),
  constitutionPath: z.string().optional(),
  labelsPath: z.string().optional(),
  journalPath: z.string().optional(),
  /** 2 — фраза становится решающей со второго подтверждения; 1 — с первого. */
  maxAnchors: z.number().default(5),
  maxRecords: z.number().default(400),
  maxLongRecords: z.number().default(1500),
});

type PathField =
  | 'memoryPath' | 'longTermPath' | 'archivePath'
  | 'personaPath' | 'constitutionPath' | 'labelsPath' | 'journalPath';

const PATH_FILES: ReadonlyArray<readonly [PathField, string]> = [
  ['memoryPath', 'memory-core.json'],
  ['longTermPath', 'memory-longterm.json'],
  ['archivePath', 'memory-archive.json'],
  ['personaPath', 'persona.md'],
  ['constitutionPath', 'constitution.md'],
  ['labelsPath', 'labels.json'],
  ['journalPath', 'clarifications.log'],
];

export type ResolvedConfig = z.infer<typeof Config> & Record<PathField, string>;

// Умолчаний путей нет намеренно: плагин не знает, где лежат закон и память.
// Пути приходят из конфига — каталогом (dataDir) или каждым файлом отдельно.
export function resolveConfig(raw: z.infer<typeof Config>): ResolvedConfig {
  const base = raw.dataDir === undefined ? '' : raw.dataDir.trim();
  const resolved: Record<string, unknown> = { ...raw };
  const missing: string[] = [];
  for (const [key, file] of PATH_FILES) {
    const given = typeof raw[key] === 'string' ? raw[key]!.trim() : '';
    if (given.length > 0) resolved[key] = given;
    else if (base.length > 0) resolved[key] = path.join(base, file);
    else missing.push(key);
  }
  if (missing.length > 0) {
    throw new Error(`Память не запущена: не заданы пути ${missing.join(', ')}. `
      + 'Задай в конфиге плагина dataDir — каталог данных памяти — или каждый путь отдельно (пример — examples/cordis.patch.yml).');
  }
  return resolved as ResolvedConfig;
}

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
}

function tagSuffix(record: { tags: string[] }): string {
  return record.tags.length > 0 ? ` {${record.tags.join(', ')}}` : '';
}

/**
 * Вес объявлен как 0–9, в описании инструмента и в промпте. Значение вне
 * диапазона — отказ, а не тихое приведение: `99` занимает место навсегда, а
 * мусор вместо числа в JSON превращается в `null` и ведёт себя как вес 0.
 */
export function weightProblem(value: unknown): string | null {
  if (value === undefined) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return `вес — число 0–9, передано «${String(value)}»`;
  if (number < 0 || number > 9) return `вес — 0–9, передано ${number}`;
  return null;
}

/** Compact one-liner used by memory_search: id, weight, kind, trigger, tags, clipped essence. */
export function formatBrief(record: MemoryRecord): string {
  const mark = record.pinned ? '★ ' : '';
  const kind = record.kind === 'факт' ? '' : ` (${record.kind})`;
  const label = record.label !== null ? ` [${record.label}]` : '';
  const stale = record.superseded_by !== null ? ` [устарело → #${record.superseded_by}]` : '';
  const staleBasis = record.superseded_by === null && record.stale_reason !== null
    ? ` [устарело: ${record.stale_reason}]` : '';
  const confirms = record.confirm_id !== null ? ` ↳#${record.confirm_id}` : '';
  return `#${record.id} [${record.moral_weight}]${kind}${label}${stale}${staleBasis}${confirms} ${mark}${record.trigger}${tagSuffix(record)} — ${clip(record.essence, LIST_ESSENCE_CHARS)}`;
}

export function formatFull(record: MemoryRecord): string {
  const lines = [
    `#${record.id} [${record.moral_weight}]${record.pinned ? ' ★' : ''} (${record.kind}) ${record.trigger}`,
  ];
  if (record.tags.length > 0) lines.push(`Теги: ${record.tags.join(', ')}`);
  if (record.label !== null) lines.push(`Метка: ${record.label}`);
  if (record.aliases.length > 0) lines.push(`Алиасы: ${record.aliases.join(', ')}`);
  lines.push(`Суть: ${record.essence}`);
  if (record.cause !== null) lines.push(`Причина: ${record.cause}`);
  if (record.confirm_id !== null) lines.push(`Подтверждает: #${record.confirm_id}`);
  if (record.kind === 'вывод') {
    lines.push(`Основание: ${record.evidence.length > 0 ? record.evidence.map((id) => `#${id}`).join(', ') : 'не указано'}`);
  }
  if (record.supersedes.length > 0) lines.push(`Отменяет: ${record.supersedes.map((id) => `#${id}`).join(', ')}`);
  if (record.superseded_by !== null) lines.push(`Устарело: заменено #${record.superseded_by}`);
  if (record.stale_reason !== null) lines.push(`Устарело: ${record.stale_reason}`);
  lines.push(`Источник: ${record.source}${record.session ? `, сессия ${record.session}` : ''}, сказано ${record.said_at.slice(0, 16).replace('T', ' ')}`);
  lines.push(`Формулировка: ${record.formulated_by}${record.formulated_by === 'agent' ? ' (пересказ агента, не дословные слова оператора)' : ''}`);
  lines.push(`Обновлено: ${record.updated_at}, обращений: ${record.hits}`);
  return lines.join('\n');
}

function formatVerbatim(record: VerbatimRecord): string {
  const lines = [
    `verbatim:${record.id} [${record.moral_weight}] ★ ${record.trigger}`,
  ];
  if (record.tags.length > 0) lines.push(`Теги: ${record.tags.join(', ')}`);
  if (record.aliases.length > 0) lines.push(`Алиасы: ${record.aliases.join(', ')}`);
  if (record.label !== null) lines.push(`Метка: ${record.label}`);
  lines.push(`Текст дословно: ${record.essence}`);
  lines.push(`Источник: ${record.source}, записано: ${record.pinned_at}`);
  return lines.join('\n');
}

function formatLong(record: LongRecord, prefix = 'long'): string {
  const cause = record.cause ? ` Причина: ${record.cause}` : '';
  const evidence = record.kind === 'вывод' ? ` ← ${record.evidence.map((id) => `#${id}`).join(', ')}` : '';
  const stale = record.superseded_by != null
    ? ` [устарело → #${record.superseded_by}]`
    : record.stale_reason != null ? ` [устарело: ${record.stale_reason}]` : '';
  return `${prefix}:${record.id} [${record.moral_weight}] (${record.kind})${stale} ${record.trigger} — ${record.essence}${cause}${evidence}`
    + ` (в дальней с ${record.archived_at.slice(0, 10)})`;
}

function formatCold(record: ColdRecord): string {
  const cause = record.cause ? ` Причина: ${record.cause}` : '';
  const evidence = record.kind === 'вывод' ? ` ← ${record.evidence.map((id) => `#${id}`).join(', ')}` : '';
  const stale = record.superseded_by != null
    ? ` [устарело → #${record.superseded_by}]`
    : record.stale_reason != null ? ` [устарело: ${record.stale_reason}]` : '';
  const note = record.note ? ` Пометка: ${record.note}` : '';
  return `cold:${record.id} [${record.moral_weight}] (${record.kind})${stale} ${record.trigger} — ${record.essence}${cause}${evidence}`
    + ` (заморожено ${record.frozen_at.slice(0, 10)})${note}`;
}

/**
 * Поверхность ядра, которой пользуется плагин. Отдельный тип: cordis собирает
 * её из сервисов во время работы, и в статических типах `Context` полей `tools`
 * и события `system-prompt/assemble` нет, а в работе они есть.
 */
interface PluginApi {
  tools: { register(definition: unknown): void };
  on(event: string, handler: (...args: unknown[]) => unknown): void;
}

export function apply(ctx: Context, raw: z.infer<typeof Config>) {
  const config = resolveConfig(raw);
  const api = ctx as unknown as PluginApi;
  console.log(`[ЛОКАЛЬНАЯ ПАМЯТЬ] Активирована. Файл: ${config.memoryPath}, лимит ${config.maxRecords}; дальняя ${config.maxLongRecords}.`);

  const ensureDir = (file: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  };

  type FileRead =
    | { kind: 'missing' }
    | { kind: 'ok'; value: unknown }
    | { kind: 'error'; message: string };

  /**
   * Чтение, которое различает «файла нет» и «файл не прочитан». Первое — обычное
   * дело (первый запуск), второе — сбой прав, занятый файл, каталог на месте файла.
   * Пока эти два случая не различались, сбой чтения выглядел как пустая память,
   * и следующая запись сохраняла один массив поверх всей истории.
   */
  const readFileState = (file: string): FileRead => {
    try {
      const text = fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
      return { kind: 'ok', value: JSON.parse(text) };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      return { kind: 'error', message: String((error as Error)?.message ?? error) };
    }
  };

  /** Чтение, которое нельзя спутать с пустотой: сбой — ошибка, а не пустой список. */
  const readRequired = (file: string): unknown => {
    const read = readFileState(file);
    if (read.kind === 'ok') return read.value;
    if (read.kind === 'missing') return undefined;
    throw new Error(`Память не прочитана: ${file} — ${read.message}. `
      + 'Операция остановлена, чтобы не затереть данные.');
  };

  // Two kernels can load this plugin against one memory file. Each call reads
  // the whole file and writes it back, so without a lock the later writer drops
  // the earlier record and nobody notices. The lock is a file, not a variable:
  // it must be visible to the other process.
  const LOCK_WAIT_MS = 3000;
  const LOCK_POLL_MS = 10;
  const LOCK_STALE_MS = 30_000;
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  class MemoryBusyError extends Error {}

  const processAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // On Windows another user's live process answers with EPERM, not ESRCH.
      return (error as { code?: string }).code === 'EPERM';
    }
  };

  const withFileLock = async <T>(file: string, fn: () => T): Promise<T> => {
    const lockPath = `${file}.lock`;
    ensureDir(lockPath);
    const started = Date.now();
    let handle: number | undefined;
    while (handle === undefined) {
      try {
        handle = fs.openSync(lockPath, 'wx');
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
        let stale = false;
        try {
          const age = Date.now() - fs.statSync(lockPath).mtimeMs;
          if (age > LOCK_STALE_MS) {
            stale = true;
          } else if (age > 1000) {
            // A fresh lock may not carry its pid yet: only an old lock is judged.
            const pid = Number(fs.readFileSync(lockPath, 'utf-8').trim());
            if (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) stale = true;
          }
        } catch {
          // Замок есть, но прочитать его не вышло (гонка с удалением, права).
          // Без сна этот путь жёг бы процессор все три секунды ожидания.
          if (Date.now() - started > LOCK_WAIT_MS) {
            throw new MemoryBusyError('Память занята другим процессом — повтори вызов через пару секунд.');
          }
          await sleep(LOCK_POLL_MS);
          continue;
        }
        if (stale) {
          try { fs.unlinkSync(lockPath) } catch {}
          continue;
        }
        if (Date.now() - started > LOCK_WAIT_MS) {
          throw new MemoryBusyError('Память занята другим процессом — повтори вызов через пару секунд.');
        }
        await sleep(LOCK_POLL_MS);
      }
    }
    try {
      fs.writeSync(handle, String(process.pid));
      return fn();
    } finally {
      try { fs.closeSync(handle) } catch {}
      try { fs.unlinkSync(lockPath) } catch {}
    }
  };

  /** Runs one read-modify-write of the memory under the cross-process lock. */
  const withMemoryLocked = async (fn: () => string): Promise<string> => {
    try {
      return await withFileLock(config.memoryPath, fn);
    } catch (error) {
      if (error instanceof MemoryBusyError) return error.message;
      throw error;
    }
  };

  const writeJson = (file: string, value: unknown): void => {
    ensureDir(file);
    const text = JSON.stringify(value, null, 4);
    // Atomic replace: a reader sees the whole old file or the whole new one,
    // never a half-written JSON, which parses as nothing and erases the memory.
    const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    fs.writeFileSync(temp, text, 'utf-8');
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(temp, file);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as { code?: string }).code;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
        // Windows keeps a file busy for a moment after another reader closed it.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try { fs.unlinkSync(temp) } catch {}
    throw lastError;
  };

  const save = (records: MemoryRecord[]): void => writeJson(config.memoryPath, coreFile(records));

  /**
   * Журнал уточнений — прибор, не память: по нему видно, сколько раз механизм
   * спросил оператора и чем кончился поиск. Дописывание, без чтения.
   */
  /**
   * Журнал — прибор, его молчание не должно останавливать работу, но и пропадать
   * молча он не должен: одна повторная попытка на «файл занят / нет прав /
   * кончилось место», затем запасной файл рядом. Так сбой записи становится
   * обнаружимым позже, а не исчезает бесследно.
   */
  const appendJournal = (entry: Record<string, unknown>): void => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
    for (const file of [config.journalPath, `${config.journalPath}.error`]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          ensureDir(file);
          fs.appendFileSync(file, line, 'utf-8');
          return;
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'ENOSPC') break;
          if (attempt === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }
    }
  };

  /**
   * Свёртка прочитанного: файлы до текущей версии (по шагам из schema.ts) и
   * пометка устаревших выводов. Непонятная версия или форма — отказ.
   *
   * Сверка одна на все слои: основание ищется и в рабочей памяти, и в дальней,
   * и в холодной. Дословные считаются живыми по номеру: перенесённая запись
   * сохраняет свой номер (см. перенос pinned ниже), поэтому вывод по ней не гаснет.
   */
  const readState = (): { core: MemoryRecord[]; long: LongRecord[]; archive: ArchiveFile; changed: boolean } => {
    const now = new Date().toISOString();
    const core = readCoreFile(readRequired(config.memoryPath), config.memoryPath, now);
    const long = readLongFile(readRequired(config.longTermPath), config.longTermPath, now);
    const archive = readArchiveFile(readRequired(config.archivePath), config.archivePath, now);
    const swept = sweepStaleLayers(
      core.value,
      long.value,
      archive.value.cold,
      new Set(archive.value.verbatim.map((record) => record.id)),
    );
    return {
      core: swept.core,
      long: swept.long,
      archive: { ...archive.value, cold: swept.cold },
      changed: core.changed || long.changed || archive.changed || swept.changed > 0,
    };
  };

  /**
   * Чтение без права на запись: поиск, чтение и список только смотрят. Иначе
   * переселение или пометка устаревшего, случившиеся при чтении, сохраняют файл
   * массивом, прочитанным до параллельной записи, и стирают её целиком.
   */
  const readMemory = (): MemoryRecord[] => readState().core;

  /** Чтение с закреплением переселения и пометок. Только под замком памяти. */
  const load = (): MemoryRecord[] => {
    const state = readState();
    if (state.changed) {
      save(state.core);
      saveLong(state.long);
      saveArchive(state.archive);
    }
    return state.core;
  };

  const loadLong = (): LongRecord[] => {
    const parsed = readRequired(config.longTermPath);
    return readLongFile(parsed, config.longTermPath, new Date().toISOString()).value;
  };

  const saveLong = (long: LongRecord[]): void => writeJson(config.longTermPath, longFile(long));

  const loadArchive = (): ArchiveFile => {
    const parsed = readRequired(config.archivePath);
    return readArchiveFile(parsed, config.archivePath, new Date().toISOString()).value;
  };

  const saveArchive = (archive: ArchiveFile): void => writeJson(config.archivePath, archiveFile(archive));

  /**
   * Повреждённый файл — не «пустая память»: «нет данных» перезаписать можно,
   * «сломаны» — нельзя. Проверка та же, что у читателя: формат, версия, схема,
   * миграции. Поэтому «файл новее сборки» останавливает работу до записи.
   */
  const dataProblems = (): string[] => {
    const nowIso = new Date().toISOString();
    const check = (file: string, parse: (value: unknown) => unknown): string | null => {
      const read = readFileState(file);
      if (read.kind === 'missing') return null;
      if (read.kind === 'error') return `${file}: ${read.message}`;
      try {
        parse(read.value);
        return null;
      } catch (error) {
        return error instanceof MemoryFileError
          ? error.message
          : `${file}: ${String((error as Error)?.message ?? error)}`;
      }
    };
    return [
      check(config.memoryPath, (value) => readCoreFile(value, config.memoryPath, nowIso)),
      check(config.longTermPath, (value) => readLongFile(value, config.longTermPath, nowIso)),
      check(config.archivePath, (value) => readArchiveFile(value, config.archivePath, nowIso)),
    ].filter((problem): problem is string => problem !== null);
  };

  /** Отказ до чтения и записи: одна запись после поломки не должна затирать память. */
  const refuseIfBroken = (): string | null => {
    const problems = dataProblems();
    if (problems.length === 0) return null;
    appendJournal({ event: 'corrupt', verdict: 'ОТКАЗ', problems });
    return 'Память не читается: ' + problems.join('; ')
      + '. Операция остановлена, чтобы не затереть данные; восстанови файл из бэкапа ds-guard\\backups.';
  };

  /** Renders hits from every layer: memory_search and the topic view share it. */
  const formatHits = (
    hits: SearchHit[],
    core: MemoryRecord[],
    long: LongRecord[],
    archive: ArchiveFile,
    strength?: Map<string, string>,
  ): string =>
    hits.map((hit) => {
      const layerTag = `[${LAYER_LABELS[hit.layer]}]`;
      const mark = strength?.get(`${hit.layer}:${hit.id}`) ?? '';
      if (hit.layer === 'core') {
        const record = core.find((candidate) => candidate.id === hit.id)!;
        return `- ${layerTag} ${formatBrief(record)}${mark}`;
      }
      if (hit.layer === 'verbatim') {
        const record = archive.verbatim.find((candidate) => candidate.id === hit.id)!;
        // Verbatim is authoritative and rare: quoting it clipped invites misquotes.
        return `- ${layerTag} verbatim:${record.id} [${record.moral_weight}] ${record.trigger} — ${record.essence}${mark}`;
      }
      if (hit.layer === 'long') {
        const record = long.find((candidate) => candidate.id === hit.id)!;
        return `- ${layerTag} ${formatLong(record)}${mark}`;
      }
      const record = archive.cold.find((candidate) => candidate.id === hit.id)!;
      return `- ${layerTag} ${formatCold(record)}${mark}`;
    }).join('\n');

  let labelsCache: { list: string[]; mtimeMs: number } | undefined;
  const loadLabels = (): string[] => {
    try {
      const stat = fs.statSync(config.labelsPath);
      if (labelsCache === undefined || labelsCache.mtimeMs !== stat.mtimeMs) {
        const parsed = JSON.parse(fs.readFileSync(config.labelsPath, 'utf-8').replace(/^\uFEFF/, ''));
        const list = Array.isArray(parsed?.labels)
          ? parsed.labels.map((item: any) => String(item ?? '').trim()).filter((item: string) => item.length > 0)
          : [];
        labelsCache = { list, mtimeMs: stat.mtimeMs };
      }
      return labelsCache.list;
    } catch {
      labelsCache = { list: [], mtimeMs: 0 };
      return [];
    }
  };

  /** Demotion chain: core -> long -> cold. Nothing leaves the hierarchy. */
  const demote = (evicted: MemoryRecord[]): { long: number; cold: number } => {
    if (evicted.length === 0) return { long: 0, cold: 0 };
    const now = new Date().toISOString();
    const moved = appendLong(loadLong(), evicted, now, config.maxLongRecords);
    saveLong(moved.long);
    if (moved.overflow.length === 0) return { long: evicted.length, cold: 0 };
    const archive = loadArchive();
    const cold = appendCold(archive.cold, moved.overflow, now);
    saveArchive({ ...archive, cold });
    return { long: evicted.length - moved.overflow.length, cold: moved.overflow.length };
  };

  api.tools.register({
    name: 'memory_add',
    description: `Запись: факт, решение (cause), правило, запрет, вывод (evidence); moral_weight — вес 0–9 (важность). pinned — дословно. label — метка из словаря ${config.labelsPath}. confirm_id без relation=confirm — факт-подтверждение со ссылкой на запись.`,
    parameters: {
      type: 'object',
      properties: {
        trigger: { type: 'string' },
        essence: { type: 'string' },
        moral_weight: { type: 'number' },
        tags: { type: 'array', items: { type: 'string' } },
        aliases: { type: 'array', items: { type: 'string' } },
        kind: { type: 'string', enum: ['факт', 'решение', 'правило', 'запрет', 'вывод'] },
        label: { type: 'string' },
        cause: { type: 'string' },
        evidence: { type: 'array', items: { type: 'number' } },
        supersedes: { type: 'array', items: { type: 'number' } },
        unsupersede: { type: 'boolean' },
        relation: { type: 'string', enum: ['new', 'confirm'] },
        confirm_id: { type: 'number' },
        session: { type: 'string' },
        formulated_by: { type: 'string', enum: ['operator', 'agent'], description: 'кто сформулировал: operator — дословно сказано оператором, agent — пересказ агента (по умолчанию agent)' },
        pinned: { type: 'boolean' },
        force: { type: 'boolean' },
      },
      required: ['trigger', 'essence', 'moral_weight'],
    },
    output: { schema: { type: 'string' }, render: (_: any, value: any) => [{ type: 'text', text: String(value) }] },
    async execute(args: any) {
      const broken = refuseIfBroken();
      if (broken !== null) return broken;
      const now = new Date().toISOString();
      const trigger = String(args?.trigger ?? '').trim();
      // В журнал попадают только те исходы, которых нет в самих данных: отказ
      // (запись не появилась — следа нет) и уточнение (меняет запись на месте).
      // Добавления, правки и вытеснения восстанавливаются по created_at/updated_at/
      // archived_at, поэтому второй раз их не пишем.
      const refuse = (reason: string, text: string): string => {
        appendJournal({ event: 'refused', reason, trigger: trigger.length > 0 ? trigger : undefined });
        return text;
      };
      const badWeight = weightProblem(args?.moral_weight);
      if (badWeight !== null) return refuse('weight', `Не записано: ${badWeight}. Вес не изменён.`);
      const vocabulary = loadLabels();
      const wantedLabel = args?.label === undefined ? undefined : cleanLabel(args.label);
      if (wantedLabel !== undefined && wantedLabel !== null && !vocabulary.includes(wantedLabel)) {
        return refuse('label', `Не записано: метки «${wantedLabel}» нет в словаре ${config.labelsPath}.`
          + ' Передай метку из словаря (или «разное»).');
      }

      if (args?.kind === 'вывод' && args?.pinned === true) {
        return refuse('pinned-inference', 'Не записано: вывод не может быть дословным. Дословно хранится только сказанное.');
      }

      // The whole read-modify-write runs under one lock: a second kernel waits,
      // rereads the current file, and appends instead of overwriting it with a
      // copy it read before the first kernel wrote.
      return await withMemoryLocked(() => {
        const brokenNow = refuseIfBroken();
        if (brokenNow !== null) return brokenNow;
        // Exact text goes to the verbatim segment and never occupies the short-term tier.
        if (args?.pinned === true) {
          const archive = loadArchive();
          // Номер дословной не должен совпасть ни со следом удалённой, ни с записью
          // рабочей памяти: блок 100000 — запас в одну сторону, а не общая зона.
          const beforeCore = load();
          const beforeLong = loadLong();
          // Перенесённая запись сохраняет свой рабочий номер — поэтому её номер
          // входит в занятые: новый рабочий номер не должен с ним совпасть.
          const workerIds = [...beforeCore, ...beforeLong, ...archive.cold].map((record) => record.id)
            .concat(archive.verbatim.map((record) => record.id).filter((id) => id < VERBATIM_ID_BASE));
          const tombstoneIds = archive.removed.map((item) => item.id);
          const key = recordKey(trigger);
          const moving = beforeCore.find((record) => recordKey(record.trigger) === key);
          const result = addVerbatim(archive.verbatim, {
            trigger,
            essence: String(args?.essence ?? ''),
            moral_weight: args?.moral_weight,
            tags: args?.tags,
            aliases: args?.aliases,
            label: args?.label,
            // Автор дословной записи — тот, кто её сформулировал. Иначе слова
            // агента, записанные дословно, приписываются оператору и провенанс врёт.
            // Без явного автора — agent, как и у рабочих записей: молчание не делает
            // пересказ агента словами оператора.
            source: args?.formulated_by === 'operator' ? 'operator' : 'agent',
            session: args?.session,
          }, now, workerIds, tombstoneIds, moving?.id);
          saveArchive({ ...archive, verbatim: result.verbatim });
          // Move, not copy: the same trigger must not live in two layers. Номер
          // записи при этом остаётся прежним — ссылки evidence/supersedes живы.
          const kept = beforeCore.filter((record) => recordKey(record.trigger) !== key);
          const movedFromCore = kept.length !== beforeCore.length;
          if (movedFromCore) save(kept);
          // Внизу ничего не удаляется: если тема уже вытеснялась, старая копия
          // остаётся в дальней или холодной. Молчать об этом нельзя — в памяти
          // оказываются две записи об одном, и вторая не видна из ответа.
          const farCopies = [
            ...loadLong().filter((record) => recordKey(record.trigger) === key).map((record) => `long:${record.id}`),
            ...archive.cold.filter((record) => recordKey(record.trigger) === key).map((record) => `cold:${record.id}`),
          ];
          const farNote = farCopies.length > 0
            ? ` Та же тема осталась в нижних слоях: ${farCopies.join(', ')} — это старая копия,`
              + ' она не удаляется; отмена — только новой записью.'
            : '';
          const coreNote = movedFromCore ? ' Из рабочей памяти убрана запись с тем же ключом; номер записи сохранён.' : '';
          const verb = result.action === 'updated' ? 'обновлён' : 'записан';
          return `Дословный текст ${verb} в verbatim. Всего дословных: ${result.verbatim.length}.${coreNote}${farNote}`;
        }

        const verbatimHit = loadArchive().verbatim.some((record) => recordKey(record.trigger) === recordKey(trigger));
        if (verbatimHit) {
          return refuse('verbatim', 'Уже хранится дословно в verbatim — не дублирую. Чтобы изменить текст, повтори с pinned: true.');
        }

        const records = load();
        const longBefore = loadLong();
        const archiveBefore = loadArchive();
        // Номера всех рабочих слоёв — вход для единственного владельца правил (ids.ts):
        // id сохраняется при переезде, поэтому номер не может быть занят записью из
        // дальней памяти или cold. Дословные живут своим блоком и сюда не входят.
        const workerIds = [...records, ...longBefore, ...archiveBefore.cold].map((record) => record.id)
          .concat(archiveBefore.verbatim.map((record) => record.id).filter((id) => id < VERBATIM_ID_BASE));
        // Основания вне рабочей памяти: вывод можно построить и на вытесненной записи.
        const externalBasis = new Map<number, { kind: string; superseded_by: number | null }>(
          [...longBefore, ...archiveBefore.cold].map((record) => [record.id, { kind: record.kind, superseded_by: record.superseded_by }]),
        );
        const relation = args?.relation === 'confirm' ? 'confirm' : args?.relation === 'new' ? 'new' : null;
        const supersedesList = Array.isArray(args?.supersedes) ? args.supersedes : [];
        // Отмена может адресовать и запись в дальней памяти: маркер ставится там, где запись лежит.
        // Холодная — архив: её не отменяем, только отдельная тема (relation: 'new').
        const coreIdSet = new Set(records.map((record) => record.id));
        const longIdSet = new Set(longBefore.map((record) => record.id));
        const coldIdSet = new Set(archiveBefore.cold.map((record) => record.id));
        const coreSupersedes: number[] = supersedesList.filter((value: unknown) => coreIdSet.has(Number(value))).map(Number);
        const longSupersedes: number[] = supersedesList.filter((value: unknown) => !coreIdSet.has(Number(value)) && longIdSet.has(Number(value))).map(Number);
        const unknownSupersedes: unknown[] = supersedesList.filter((value: unknown) => !coreIdSet.has(Number(value)) && !longIdSet.has(Number(value)));
        if (unknownSupersedes.length > 0) {
          const coldTarget = unknownSupersedes.find((value) => coldIdSet.has(Number(value)));
          return coldTarget !== undefined
            ? refuse('cold-supersede', `Не записано: cold:${coldTarget} — архив, отмена не предусмотрена. Если это отдельная тема, добавь relation: 'new'.`)
            : refuse('unknown-id', `Не записано: нет записи с id ${unknownSupersedes.map(String).join(', ')}.`);
        }
        const gate = relation === null && supersedesList.length === 0 && args?.force !== true && args?.unsupersede !== true && args?.confirm_id === undefined;
        // Similar records are shown before writing: a silent neighbour is how
        // contradictions are born years later. Дальняя память — сосед того же рода.
        const probe = `${trigger}. ${String(args?.essence ?? '')}`;
        const farDupe = gate
          ? [...longBefore, ...archiveBefore.cold].find((record) => recordKey(record.trigger) === recordKey(trigger))
          : undefined;
        if (farDupe !== undefined) {
          const inLong = longBefore.some((record) => record.id === farDupe.id);
          const place = inLong ? `long:${farDupe.id}` : `cold:${farDupe.id}`;
          return refuse('far-duplicate', `Не записано: в дальней или холодной памяти уже есть запись с тем же ключом — ${place} «${farDupe.trigger}». `
            + (inLong
              ? "Если это замена — supersedes: [id]; если отдельная тема — relation: 'new'."
              : "Если это отдельная тема, добавь relation: 'new'."));
        }
        const lookalikes = gate
          ? [...search(records, probe, 3), ...search(longBefore as unknown as MemoryRecord[], probe, 3)]
            .filter((record) => recordKey(record.trigger) !== recordKey(trigger))
          : [];
        if (lookalikes.length > 0) {
          appendJournal({ event: 'refused', reason: 'lookalike', trigger });
          return 'Не записано: в памяти есть похожее.\n'
            + lookalikes.map((record) => `- ${longBefore.some((candidate) => candidate.id === record.id) ? `long:${record.id}` : `#${record.id}`} «${record.trigger}» — ${clip(record.essence, 100)}`).join('\n')
            + "\nОпредели отношение: supersedes: [id] — отменяет (в том числе запись в дальней); relation: 'confirm' + confirm_id: id — уточняет существующую; relation: 'new' — отдельная тема. Для холодной отмена недоступна — relation: 'new'.";
        }
        if (relation === 'confirm') {
          const confirmId = Number(args?.confirm_id);
          const index = records.findIndex((record) => record.id === confirmId);
          if (index < 0) return `Не записано: confirm_id #${confirmId} не найден.`;
          const target = records[index];
          const statedEvidence: number[] | null = Array.isArray(args?.evidence)
            ? args.evidence.map(Number).filter((id: number) => Number.isInteger(id) && id >= 0)
            : null;
          const finalKind = args?.kind === undefined ? target.kind : cleanKind(args.kind);
          const finalCause = args?.cause === undefined ? target.cause : cleanCause(args.cause);
          // Уточнение проходит те же инварианты, что и запись: решение — с причиной,
          // вывод — с годным основанием; иначе «confirm» был бы обходом правил.
          if (finalKind === 'решение' && finalCause === null) {
            appendJournal({ event: 'refused', reason: 'cause', trigger, confirm_id: confirmId });
            return 'Не записано: решение без причины. Добавь cause — почему так решено.';
          }
          if (statedEvidence !== null && finalKind !== 'вывод') {
            appendJournal({ event: 'refused', reason: 'evidence', trigger, confirm_id: confirmId });
            return 'Не записано: evidence ставится только выводу — вид записи не «вывод».';
          }
          let finalEvidence: number[] = [];
          if (finalKind === 'вывод') {
            finalEvidence = statedEvidence ?? target.evidence;
            const findBasis = (refId: number) => records.find((record) => record.id === refId)
              ?? longBefore.find((record) => record.id === refId)
              ?? archiveBefore.cold.find((record) => record.id === refId);
            const basisOk = finalEvidence.length > 0 && finalEvidence.every((refId) => {
              const ref = findBasis(refId);
              return refId !== confirmId && ref !== undefined && ref.kind !== 'вывод' && ref.superseded_by === null;
            });
            if (!basisOk) {
              appendJournal({ event: 'refused', reason: 'evidence', trigger, confirm_id: confirmId });
              return 'Не записано: у вывода нет годного основания. Нужны evidence — id фактов или решений, из которых он сделан; вывод из вывода запрещён, отменённое основание не годится.';
            }
          }
          const updated = {
            ...target,
            essence: String(args?.essence ?? '').trim() || target.essence,
            cause: finalCause,
            kind: finalKind,
            label: args?.label === undefined ? target.label : cleanLabel(args.label),
            moral_weight: args?.moral_weight === undefined ? target.moral_weight : clampWeight(args.moral_weight),
            tags: cleanTags(args?.tags).length > 0 ? cleanTags(args?.tags) : target.tags,
            aliases: cleanAliases(args?.aliases).length > 0 ? cleanAliases(args?.aliases) : target.aliases,
            evidence: finalEvidence,
            formulated_by: args?.formulated_by === undefined
              ? target.formulated_by
              : cleanFormulatedBy(args.formulated_by, target.formulated_by),
            // A correction moves "обновлено", but the moment it was said is history.
            said_at: target.said_at,
            updated_at: now,
          };
          save(records.map((record, position) => (position === index ? updated : record)));
          appendJournal({
            event: 'confirm',
            id: confirmId,
            fields: ['essence', 'cause', 'kind', 'label', 'moral_weight', 'tags', 'aliases', 'formulated_by', 'evidence']
              .filter((field) => args?.[field] !== undefined),
          });
          return `Запись #${confirmId} уточнена. Всего записей: ${records.length}.`;
        }
        const result = upsert(
          records,
          {
            trigger,
            essence: args?.essence,
            moral_weight: args?.moral_weight,
            tags: args?.tags,
            aliases: args?.aliases,
            kind: args?.kind,
            label: wantedLabel ?? undefined,
            cause: args?.cause,
            evidence: args?.evidence,
            supersedes: coreSupersedes,
            confirm_id: args?.confirm_id,
            source: args?.kind === 'вывод'
              ? 'inference'
              : args?.formulated_by === 'operator' ? 'operator' : 'agent',
            formulated_by: args?.formulated_by === 'operator' ? 'operator' : 'agent',
            session: args?.session,
          },
          now,
          config.maxRecords,
          0.2,
          args?.force === true || relation === 'new' || supersedesList.length > 0 || args?.confirm_id !== undefined,
          args?.unsupersede === true,
          workerIds,
          externalBasis,
        );
        if (result.action === 'refused') {
          appendJournal({ event: 'refused', reason: result.reason, trigger });
          if (result.reason === 'cause') {
            return 'Не записано: решение без причины. Добавь cause — почему так решено.';
          }
          if (result.reason === 'evidence') {
            return 'Не записано: у вывода нет годного основания. Нужны evidence — id фактов или решений, из которых он сделан; вывод из вывода запрещён, отменённое основание не годится.';
          }
          if (result.reason === 'derived') {
            return 'Не записано: вывод не перезаписывает сказанное. Факт остаётся фактом, вывод — отдельной записью.';
          }
          if (result.reason === 'supersede') {
            return 'Не записано: отмена отклонена. Отменять может только сказанное (не вывод) и только существующую запись; укажи supersedes — id отменяемых.';
          }
          if (result.reason === 'confirm') {
            return `Не записано: подтверждаемая запись #${String(args?.confirm_id)} не найдена.`;
          }
          if (result.reason === 'key') {
            const similar = result.similar!;
            return `Не записано: у записи #${similar.id} «${similar.trigger}» тот же стем-ключ, но другой текст.`
              + ' Переформулируй trigger или добавь force: true.';
          }
          if (result.reason === 'limit') {
            return `Не записано: лимит ${config.maxRecords} заполнен, свободных слотов нет.`;
          }
          if (result.reason === 'weak') {
            return `Не записано: лимит ${config.maxRecords} заполнен, запись слабее сохранённых.`;
          }
          const similar = result.similar!;
          return `Не записано: похоже на запись #${similar.id} «${similar.trigger}» (совпадение ${Math.round(similar.ratio * 100)}%).`
            + ' Если это та же тема — повтори с её trigger, чтобы перезаписать; если другая — добавь force: true.';
        }
        // Порядок обратный привычному: сначала дальняя и холодная, потом рабочая.
        // Если запись упадёт между файлами, вытесненная запись останется в двух
        // слоях — это видно и правится. Обратный порядок терял её из обоих.
        const moved = demote(result.evicted);
        save(result.records);
        // Отмена записи в дальней — маркером: текст остаётся, запись перестаёт быть
        // текущей. Холодный слой не редактируется.
        let coreAfter = result.records;
        if (longSupersedes.length > 0 && result.writtenId !== undefined) {
          const writtenId = result.writtenId;
          const markedLong = loadLong().map((record) => (longSupersedes.includes(record.id)
            ? { ...record, superseded_by: writtenId }
            : record));
          saveLong(markedLong);
          coreAfter = result.records.map((record) => (record.id === writtenId
            ? { ...record, supersedes: [...new Set([...record.supersedes, ...longSupersedes])] }
            : record));
          save(coreAfter);
        }
        // Сверка по всем слоям: вывод, уехавший вниз, тоже теряет силу, если его
        // основание отменено или пропало.
        const longNow = loadLong();
        const archiveNow = loadArchive();
        const swept = sweepStaleLayers(coreAfter, longNow, archiveNow.cold,
          new Set(archiveNow.verbatim.map((record) => record.id)));
        if (swept.changed > 0) {
          save(swept.core);
          saveLong(swept.long);
          saveArchive({ ...archiveNow, cold: swept.cold });
        }
        const evicted = result.evicted.length > 0
          ? ` Вытеснено вниз: ${result.evicted.map((record) => `«${record.trigger}»`).join(', ')}`
            + ` (в дальнюю: ${moved.long}, в cold: ${moved.cold}).`
          : '';
        const verb = result.action === 'updated' ? 'обновлена' : 'добавлена';
        const staled = result.staled !== undefined && result.staled.length > 0
          ? ` Устаревшими помечены выводы: ${result.staled.map((id) => `#${id}`).join(', ')} — основание отменено.`
          : '';
        const farSuperseded = longSupersedes.length > 0
          ? ` Отменена запись в дальней: ${longSupersedes.map((id: number) => `long:${id}`).join(', ')}.`
          : '';
        return `Запись ${verb}. Всего записей: ${result.records.length}.${evicted}${staled}${farSuperseded}`;
      });
    },
  });

  api.tools.register({
    name: 'memory_search',
    description: 'Поиск по слоям с 2–3 формулировками (queries); scope — один слой. Ответ начинается с ВЕРДИКТА: НАЙДЕНО (по словам заголовка/алиасов/тегов или по смыслу — либо два сильных свидетеля (метка, алиас), либо один сильный и один слабый; «разное» сильным не считается), УТОЧНИТЬ (точного нет — три варианта на выбор оператора), ПУСТО (совпадений нет). '
      + 'По умолчанию без холодного слоя: cold достаётся только по scope: cold. by_label: true + label — «что есть по теме» без запроса. Полный текст — memory_get.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        queries: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: ['all', 'local', 'verbatim', 'long', 'cold'] },
        label: { type: 'string' },
        by_label: { type: 'boolean' },
        include_superseded: { type: 'boolean' },
      },
      required: [],
    },
    output: { schema: { type: 'string' }, render: (_: any, value: any) => [{ type: 'text', text: String(value) }] },
    async execute(args: any) {
      const broken = refuseIfBroken();
      if (broken !== null) return broken;
      const variants = Array.isArray(args?.queries)
        ? args.queries.map((item: any) => String(item ?? '').trim()).filter((item: string) => item.length > 0)
        : [];
      const single = String(args?.query ?? '').trim();
      const queries: string[] = (variants.length > 0 ? variants : single.length > 0 ? [single] : []).slice(0, 3);
      // Неизвестный scope раньше доходил до поиска и ронял его TypeError вместо
      // ответа. Ошибка входа — слово, а не падение инструмента.
      const SCOPES = ['all', 'local', 'verbatim', 'long', 'cold'] as const;
      const rawScope = args?.scope === undefined ? undefined : String(args.scope).trim();
      if (rawScope !== undefined && !(SCOPES as readonly string[]).includes(rawScope)) {
        return `Не искал: scope «${rawScope}» неизвестен. Допустимо: ${SCOPES.join(', ')} — по умолчанию без холодного слоя.`;
      }
      const scope = rawScope as (typeof SCOPES)[number] | undefined;
      const label = args?.label === undefined ? undefined : String(args.label).trim() || undefined;
      // Обычный запрос не платит за холодный слой: он остаётся на диске целиком
      // и достаётся только по прямому указанию (scope: cold).
      const order: Layer[] = scope === undefined
        ? [...SEARCH_ORDER_DEFAULT]
        : scope === 'all' ? ['core', 'verbatim', 'long', 'cold'] : [scope === 'local' ? 'core' : scope as Layer];
      // Сверка до поиска: вывод с мёртвым основанием не должен быть находкой, в каком бы слое он ни лежал.
      const sweptLayers = (() => {
        const coreNow = readMemory();
        const longNow = loadLong();
        const archiveNow = loadArchive();
        const sweptNow = sweepStaleLayers(coreNow, longNow, archiveNow.cold,
          new Set(archiveNow.verbatim.map((record) => record.id)));
        return { core: sweptNow.core, long: sweptNow.long, archive: { ...archiveNow, cold: sweptNow.cold } };
      })();
      const core = sweptLayers.core;
      const long = sweptLayers.long;
      const archive = sweptLayers.archive;
      const layers = { core, verbatim: archive.verbatim, long, cold: archive.cold };
      // Topic view: a label answers "what is this about", so it needs no query.
      if (args?.by_label === true) {
        if (label === undefined) return `Режим по метке: нужен label из словаря ${config.labelsPath}.`;
        if (!loadLabels().includes(label)) return `Метки «${label}» нет в словаре ${config.labelsPath}.`;
        const byLabel = searchByLabel(layers, label, config.maxAnchors, order, args?.include_superseded === true);
        appendJournal({
          event: 'by_label',
          label,
          found: byLabel.length,
          layers: order,
          note: 'метка — тема, не доказательство',
        });
        if (byLabel.length === 0) {
          return `По метке «${label}» записей нет. Это не значит, что записи нет: метку могли не поставить — ищи лексикой.`;
        }
        return `Записи по метке «${label}»:\n${formatHits(byLabel, core, long, archive)}`;
      }
      if (queries.length === 0) return 'Пустой запрос.';
      // Одно слово не доказывает, что спросили про эту запись. Вместо запрета —
      // разбор слова по темам и просьба переформулировать: уточняет оператор.
      if (queries.every((query) => contentStems(query).length === 1)) {
        const queryStems = [...new Set(queries.flatMap((query) => contentStems(query)))];
        const topics: string[] = [];
        for (const candidate of loadLabels()) {
          const own = contentStems(candidate);
          if (!own.some((stem) => queryStems.some((queryStem) => sameWord(queryStem, stem)))) continue;
          const count = core.filter((record) => record.label === candidate).length
            + long.filter((record) => record.label === candidate).length
            + archive.cold.filter((record) => record.label === candidate).length;
          topics.push(`«${candidate}» — ${count}`);
        }
        appendJournal({ event: 'ask', verdict: 'УТОЧНИТЬ', queries, reason: 'single-word', topics });
        return 'ВЕРДИКТ: УТОЧНИТЬ — запрос из одного слова: '
          + `${queries.map((query) => `«${query}»`).join(', ')}. `
          + 'Одно слово не доказывает, что спросили про эту запись, — закрыть им вопрос нельзя.\n'
          + (topics.length > 0
            ? `Слово отзывается в темах (метка — сколько записей): ${topics.slice(0, 5).join(', ')}.\n`
            : 'Ни одна метка словаря на это слово не отозвалась.\n')
          + 'Переформулируй запрос двумя-тремя фразами и уточни у оператора, что имелось в виду.';
      }
      const strict = searchLayersMany(layers, queries, config.maxAnchors, order, args?.include_superseded === true, label);
      // Weak matches are never presented as finds: a single essence word is not
      // evidence. They are shown only as a fallback and named as weak, so «не
      // нашлось» stays different from «такой записи нет».
      const hits = strict.length > 0
        ? strict
        : searchLayersMany(layers, queries, config.maxAnchors, order, args?.include_superseded === true, label, LOOSE_RELEVANCE);
      if (hits.length === 0) {
        // Счёт — только по слоям из order: «просмотрено» должно значить «сравнено», а не «лежит в памяти».
        const layerSize: Record<Layer, number> = {
          core: core.length,
          verbatim: archive.verbatim.length,
          long: long.length,
          cold: archive.cold.length,
        };
        const layerWord: Record<Layer, string> = {
          core: 'кратковременных',
          verbatim: 'дословных',
          long: 'дальних',
          cold: 'холодных',
        };
        const total = order.reduce((sum, layer) => sum + layerSize[layer], 0);
        const breakdown = order.map((layer) => `${layerWord[layer]} ${layerSize[layer]}`).join(', ');
        const coldNote = order.includes('cold') ? '' : ' Холодный слой не искался — он только по scope: cold.';
        appendJournal({ event: 'empty', verdict: 'ПУСТО', queries, checked: total, layers: order });
        return `ВЕРДИКТ: ПУСТО — просмотрено ${total} записей (${breakdown}), совпадений нет.${coldNote}\n`
          + 'Это значит «по этим словам в просмотренных слоях ничего нет», а не «этого не было»: переформулируй (2–3 варианта) '
          + 'или спроси по метке — by_label: true + label.';
      }
      // Counting a find as a use lets eviction keep what is actually retrieved.
      const coreIds = hits.filter((hit) => hit.layer === 'core').map((hit) => hit.id);
      if (coreIds.length > 0) {
        // Re-read inside the lock: a hit counter must not write back a stale array.
        await withMemoryLocked(() => {
          save(registerHits(load(), coreIds));
          return '';
        });
      }
    // Вердикт считается здесь, а не в модели: «нашлось» — это совпадение в
    // заголовке, алиасе или теге либо по смыслу, а не совпадение слов в сути.
      // Каждый слой отдаёт свою запись: иначе вердикт не видит verbatim и cold,
      // и точное совпадение с дословной остаётся «точного нет».
      const recordOf = (hit: SearchHit): MemoryRecord | LongRecord | VerbatimRecord | ColdRecord | undefined => {
        if (hit.layer === 'core') return core.find((record) => record.id === hit.id);
        if (hit.layer === 'long') return long.find((record) => record.id === hit.id);
        if (hit.layer === 'verbatim') return archive.verbatim.find((record) => record.id === hit.id);
        return archive.cold.find((record) => record.id === hit.id);
      };
      const covers = (record: MemoryRecord | LongRecord | VerbatimRecord | ColdRecord): number => {
        let key = 0;
        for (const query of queries) {
          key = Math.max(key, keyCoverage(record, query));
        }
        return key;
      };
      const exact = hits.filter((hit) => {
        const record = recordOf(hit);
        if (record === undefined) return false;
        if (covers(record) >= KEY_HIT) return true;
        return closesBySense(semanticEvidence(record as any, queries), (record as any).label);
      });
      if (exact.length > 0) {
        const shown = exact.slice(0, config.maxAnchors);
        const bySemantic = shown
          .filter((hit) => {
            const record = recordOf(hit);
            if (record === undefined) return false;
            if (covers(record) >= KEY_HIT) return false;
            return closesBySense(semanticEvidence(record as any, queries), (record as any).label);
          })
          .map((hit) => `#${hit.id}`);
        const note = bySemantic.length > 0 ? `, по смыслу: ${bySemantic.join(' ')}` : '';
        // `ids` остаются числами для старых читателей, `places` дают полный адрес:
        // у слоёв своя нумерация, и verbatim:1 — не то же, что cold:1.
        appendJournal({
          event: 'found',
          verdict: 'НАЙДЕНО',
          queries,
          ids: shown.map((hit) => hit.id),
          places: shown.map((hit) => `${hit.layer}:${hit.id}`),
          bySemantic,
        });
        return `ВЕРДИКТ: НАЙДЕНО (${exact.length}${note})\n${formatHits(shown, core, long, archive)}`;
      }
      // Точного нет — три кандидата, по возможности разных по теме: три копии
      // одного варианта выбирать не помогают.
      const three: SearchHit[] = [];
      const seenLabels = new Set<string>();
      for (const hit of hits) {
        const record = recordOf(hit);
        if (record === undefined) continue;
        const topic = String((record as { label?: string | null }).label ?? '—');
        if (seenLabels.has(topic)) continue;
        seenLabels.add(topic);
        three.push(hit);
        if (three.length === 3) break;
      }
      if (three.length < 3) {
        for (const hit of hits) {
          if (three.length === 3) break;
          if (!three.includes(hit)) three.push(hit);
        }
      }
      appendJournal({
        event: 'ask',
        verdict: 'УТОЧНИТЬ',
        queries,
        ids: three.map((hit) => hit.id),
        places: three.map((hit) => `${hit.layer}:${hit.id}`),
      });
      // Кандидат без указания близости — лотерея: оператор не знает, какой из трёх
      // ближе. Сила считается тем же замером, что и вердикт: покрытие ключа и
      // смысловые свидетели.
      const strength = new Map<string, string>();
      for (const hit of three) {
        const record = recordOf(hit);
        if (record === undefined) continue;
        let key = 0;
        for (const query of queries) key = Math.max(key, keyCoverage(record, query));
        const signs = semanticEvidence(record as any, queries).length;
        const word = key >= 0.5 || signs >= 2 ? 'сильная' : key >= 0.25 ? 'средняя' : 'слабая';
        strength.set(`${hit.layer}:${hit.id}`, ` — близость: ${word} (ключ ${Math.round(key * 100) / 100})`);
      }
      return 'ВЕРДИКТ: УТОЧНИТЬ — точного совпадения нет.\n'
        + `${formatHits(three, core, long, archive, strength)}\n`
        + 'Близость: сильная — совпала половина слов заголовка или два смысловых поля; средняя — четверть слов; слабая — совпали только слова сути.\n'
        + 'Спроси оператора, какое из трёх он имел в виду. Если ни одно — не пиши ничего: попроси описать своими словами. '
        + 'После выбора оператора запиши, что выбрано, и продолжай.';
    },
  });

  api.tools.register({
    name: 'memory_get',
    description: 'Полный текст записи по id. Форматы: 12 (кратковременная), verbatim:3, long:7, cold:5.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    output: { schema: { type: 'string' }, render: (_: any, value: any) => [{ type: 'text', text: String(value) }] },
    async execute(args: any) {
      const broken = refuseIfBroken();
      if (broken !== null) return broken;
      const raw = String(args?.id ?? '').trim();
      const [prefix, digits] = raw.includes(':') ? raw.split(':', 2) : ['core', raw];
      const id = Number(digits);
      if (!Number.isInteger(id) || id < 0) return `Некорректный id: ${raw}`;
      if (prefix === 'verbatim' || prefix === 'long' || prefix === 'cold') {
        const archiveNow = loadArchive();
        const longNow = loadLong();
        const sweptGet = sweepStaleLayers(readMemory(), longNow, archiveNow.cold,
          new Set(archiveNow.verbatim.map((record) => record.id)));
        const archive = { ...archiveNow, cold: sweptGet.cold };
        if (prefix === 'verbatim') {
          const record = archive.verbatim.find((candidate) => candidate.id === id);
          if (record !== undefined) return formatVerbatim(record);
          const tomb = archive.removed.find((item) => item.id === id);
          if (tomb !== undefined) {
            return `Дословная verbatim:${id} удалена ${tomb.removed_at.slice(0, 10)}: «${tomb.trigger}». Причина: ${tomb.reason}`;
          }
          return `Запись verbatim:${id} не найдена.`;
        }
        if (prefix === 'cold') {
          const record = archive.cold.find((candidate) => candidate.id === id);
          return record === undefined ? `Запись cold:${id} не найдена.` : formatCold(record);
        }
        const record = sweptGet.long.find((candidate) => candidate.id === id);
        if (record === undefined) return `Запись long:${id} не найдена.`;
        const replacedLong = record.superseded_by !== null ? `\nУстарело: заменено #${record.superseded_by}` : '';
        const staleLong = record.stale_reason !== null ? `\nУстарело: ${record.stale_reason}` : '';
        return `long:${record.id} [${record.moral_weight}] ${record.trigger}\nСуть: ${record.essence}${replacedLong}${staleLong}\nВ дальней с ${record.archived_at.slice(0, 10)}, создано ${record.created_at.slice(0, 10)}`;
      }
      return await withMemoryLocked(() => {
        const records = load();
        const longNow = loadLong();
        const archiveNow = loadArchive();
        const sweptCore = sweepStaleLayers(records, longNow, archiveNow.cold,
          new Set(archiveNow.verbatim.map((record) => record.id)));
        const record = sweptCore.core.find((candidate) => candidate.id === id);
        if (record === undefined) return `Запись #${id} не найдена.`;
        const counted = registerHits(sweptCore.core, [id]);
        save(counted);
        return formatFull(counted.find((candidate) => candidate.id === id)!);
      });
    },
  });

  api.tools.register({
    name: 'memory_label',
    description: `Правка только метки записи: даты, сессия и обращения не меняются. label — метка из словаря ${config.labelsPath}.`,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'number' },
        label: { type: 'string' },
      },
      required: ['id', 'label'],
    },
    output: { schema: { type: 'string' }, render: (_: any, value: any) => [{ type: 'text', text: String(value) }] },
    async execute(args: any) {
      const broken = refuseIfBroken();
      if (broken !== null) return broken;
      const id = Number(args?.id);
      if (!Number.isInteger(id)) return 'Не изменено: нужен числовой id записи.';
      const wanted = cleanLabel(args?.label);
      const vocabulary = loadLabels();
      if (wanted === null || !vocabulary.includes(wanted)) {
        return `Не изменено: метки «${String(args?.label ?? '')}» нет в словаре ${config.labelsPath}.`;
      }
      return await withMemoryLocked(() => {
        const result = relabel(load(), id, wanted);
        if (!result.found) return `Не изменено: записи #${id} нет в кратковременной памяти.`;
        if (result.previous === wanted) return `Запись #${id} уже с меткой «${wanted}» — не меняю.`;
        save(result.records);
        return `Метка записи #${id}: «${result.previous ?? '—'}» → «${wanted}». Даты, сессия и обращения не тронуты.`;
      });
    },
  });

  api.tools.register({
    name: 'memory_list',
    description: 'Последние записи без поиска.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'string' }, render: (_: any, value: any) => [{ type: 'text', text: String(value) }] },
    async execute() {
      const broken = refuseIfBroken();
      if (broken !== null) return broken;
      const records = readMemory();
      if (records.length === 0) return 'Память пуста.';
      const tail = records.slice(-config.maxAnchors);
      return `Всего записей: ${records.length}. Последние ${tail.length}:\n${tail
        .map((record) => `#${record.id} [${record.moral_weight}]${record.pinned ? ' ★' : ''} ${record.trigger}: ${clip(record.essence, LIST_ESSENCE_CHARS)}`)
        .join('\n')}`;
    },
  });

  api.tools.register({
    name: 'memory_remove',
    description: 'Удаление дословной (verbatim) только по прямому указанию оператора: id вида verbatim:3, reason — слова оператора. Без причины отказ. Агент сам удаление не предлагает.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        reason: { type: 'string' },
        session: { type: 'string' },
      },
      required: ['id', 'reason'],
    },
    output: { schema: { type: 'string' }, render: (_: any, value: any) => [{ type: 'text', text: String(value) }] },
    async execute(args: any) {
      const broken = refuseIfBroken();
      if (broken !== null) return broken;
      const raw = String(args?.id ?? '').trim();
      const [prefix, digits] = raw.includes(':') ? raw.split(':', 2) : ['verbatim', raw];
      if (prefix !== 'verbatim') {
        return 'Не удалено: удаление предусмотрено только для дословных (verbatim). Остальное снимается основанием на записи, а не удалением.';
      }
      const id = Number(digits);
      if (!Number.isInteger(id) || id < 0) return `Некорректный id: ${raw}`;
      const reason = String(args?.reason ?? '').trim();
      // Без причины удаление неотличимо от «стёр, чтобы не платить».
      if (reason.length < 10) return 'Не удалено: нужна причина — прямые слова оператора, не короче 10 символов.';
      return await withMemoryLocked(() => {
        const archive = loadArchive();
        const result = removeVerbatim(archive.verbatim, archive.removed, id, reason, new Date().toISOString());
        if (!result.found) return `Запись verbatim:${id} не найдена.`;
        saveArchive({ ...archive, verbatim: result.verbatim, removed: result.removed });
        return `Дословная verbatim:${id} удалена. След: «${clip(result.record?.trigger ?? '', 80)}», причина: ${reason}`;
      });
    },
  });

  // Конституция — закон копии, а не данные плагина: текст лежит своим файлом,
  // хэш вшит в сборку. Сдвиг текста или пропажа файла — отказ загрузки, а не тихая подмена закона.
  // Менять закон: править файл, затем `tools\constitution-hash.ps1 -Update и перезапуск ядра.
  const CONSTITUTION_SHA256 = '5e8a965d0f3c3957b8363d78cae100a99121c46377c2f06d17ad51c0c23acd99';
  const readConstitution = (): string => {
    const bytes = fs.readFileSync(config.constitutionPath);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== CONSTITUTION_SHA256) {
      throw new Error(`Конституция не совпала с хэшем сборки: ${config.constitutionPath} — ${actual} ≠ ${CONSTITUTION_SHA256}. Правка без обновления хэша запрещена.`);
    }
    return bytes.toString('utf8').trim();
  };
  const CONSTITUTION = readConstitution();
  // Global behavioural rules live in a plain file so the owner can edit them without code.
  // They are admitted once per session: later assemblies leave the instructions in place.
  // The file is re-read when its mtime changes, so an edit applies from the next session.
  let personaCache: { text: string; mtimeMs: number } | undefined;
  const readPersona = (): string => {
    try {
      const stat = fs.statSync(config.personaPath);
      if (personaCache === undefined || personaCache.mtimeMs !== stat.mtimeMs) {
        personaCache = { text: fs.readFileSync(config.personaPath, 'utf-8').trim(), mtimeMs: stat.mtimeMs };
      }
      return personaCache.text;
    } catch {
      personaCache = { text: '', mtimeMs: 0 };
      return '';
    }
  };
  api.on('system-prompt/assemble', async (assembly: any) => {
    try {
      if (!Array.isArray(assembly?.sections)) return assembly;
      const has = (name: string): boolean => assembly.sections.some((section: any) => section?.name === name);
      // Секции вставляются по имени, а не по счёту вставок: повторная сборка того же
      // промпта не даёт дублей, а новая сборка в той же сессии снова получает закон и правила.
      if (!has('constitution')) {
        assembly.sections.push({ name: 'constitution', order: 0, text: `\n${CONSTITUTION}` });
      }
      if (!has('persona:rules')) {
        const rules = readPersona();
        if (rules.length > 0) {
          assembly.sections.push({ name: 'persona:rules', order: 999, text: `\n${rules}` });
        }
      }
      if (!has('local-memory:instruction')) {
        assembly.sections.push({
          name: 'local-memory:instruction',
          order: 998,
          // Лимиты — из конфига, а не литералами: обещание модели должно совпадать с тем,
          // что копия действительно держит.
          text: `\n[ПАМЯТЬ] Слои: кратковременная ${config.maxRecords}, verbatim («запомни» — дословно), дальняя ${config.maxLongRecords}, cold — только scope: cold.`
            + ' Пиши сказанное; решение — с cause, вывод — с evidence. Отношение: supersedes / confirm+confirm_id / new.'
            + ` Метка — из словаря ${config.labelsPath}; при поиске сначала метка, затем 2–3 формулировки; пустая метка — не доказательство.`
            + ' Вердикт: НАЙДЕНО — опирайся (по словам или по смыслу: два сильных свидетеля (метка, алиас) либо сильный и слабый; теги и причина слабые, «разное» сильным не считается); УТОЧНИТЬ — один вопрос с тремя вариантами; ПУСТО — так и скажи; «ни один» — не писать, попросить словами. Запрос из одного слова всегда УТОЧНИТЬ: слово не доказывает тему — переформулируй 2–3 фразами и уточни у оператора. Дословную удаляет только оператор.'
            + ' memory_get: 12, verbatim:3, long:7, cold:5.',
        });
      }
    } catch {}
    return assembly;
  });
}
