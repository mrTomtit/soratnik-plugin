/**
 * Схема файлов памяти: три файла, каждый несёт `format` и `version`.
 *
 *   core     — memory-core.json,     массив MemoryRecord
 *   long     — memory-longterm.json, массив LongRecord
 *   archive  — memory-archive.json,  три сегмента verbatim/cold/removed
 *
 * Почему формат файла, а не только форма записей: без номера версии загрузчик
 * не может отличить «старый файл» от «чужого» и приводит всё к текущей форме
 * молча. Здесь наоборот: файл без обёртки — версия 0 и честная миграция по
 * шагам; файл с непонятной версией или форматом — отказ, а не догадка.
 *
 * Модуль чистый: файлов не читает и не пишет, только разбирает значение.
 */

import { z } from 'zod'
import {
  migrate,
  migrateArchive,
  migrateLong,
  type ArchiveFile,
  type ColdRecord,
  type LongRecord,
  type MemoryRecord,
  type RemovedRecord,
  type VerbatimRecord,
} from './store.ts'

export const FORMAT_CORE = 'iskra.memory.core'
export const FORMAT_LONG = 'iskra.memory.long'
export const FORMAT_ARCHIVE = 'iskra.memory.archive'

/** Версия, которую пишет эта сборка. Ниже — миграция по шагам, выше — отказ. */
export const FILE_VERSION = 1

/** Файлы до появления версий: голый массив или объект архива без `format`. */
const LEGACY_VERSION = 0

/** Отказ схемы: текст исключения читает оператор, поэтому он на русском. */
export class MemoryFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MemoryFileError'
  }
}

const KIND = z.enum(['факт', 'решение', 'правило', 'запрет', 'вывод'])
const ID = z.number().int().nonnegative()
const TIMESTAMP = z.string()

/**
 * Пять типов записей. Схемы строгие: лишнее поле — ошибка, а не повод молча
 * его выбросить и потерять. Всё, что старые файлы недодают, добавляет
 * миграция версии 0 → 1, а не загрузчик в момент чтения.
 */
const COMMON = {
  id: ID,
  trigger: z.string(),
  essence: z.string(),
  moral_weight: z.number().min(0).max(9),
  kind: KIND,
  label: z.string().nullable(),
  cause: z.string().nullable(),
  evidence: z.array(ID),
  supersedes: z.array(ID),
  superseded_by: z.number().int().nullable(),
  stale_reason: z.string().nullable(),
  confirm_id: z.number().int().nullable(),
  source: z.string(),
  // Число меток и синонимов — правило ввода (store.ts), а не форма файла:
  // «завершение проекта» дописывает свой тег уже после чистки.
  tags: z.array(z.string()),
  aliases: z.array(z.string()),
}

export const MemoryRecordSchema: z.ZodType<MemoryRecord> = z.strictObject({
  ...COMMON,
  formulated_by: z.enum(['operator', 'agent', 'unknown']),
  session: z.string().nullable(),
  said_at: TIMESTAMP,
  created_at: TIMESTAMP,
  updated_at: TIMESTAMP,
  hits: z.number().int().nonnegative(),
  pinned: z.boolean(),
})

export const LongRecordSchema: z.ZodType<LongRecord> = z.strictObject({
  ...COMMON,
  said_at: TIMESTAMP,
  created_at: TIMESTAMP,
  archived_at: TIMESTAMP,
})

export const ColdRecordSchema: z.ZodType<ColdRecord> = z.strictObject({
  ...COMMON,
  said_at: TIMESTAMP,
  created_at: TIMESTAMP,
  archived_at: TIMESTAMP,
  frozen_at: TIMESTAMP,
  note: z.string().nullable().optional(),
})

export const VerbatimRecordSchema: z.ZodType<VerbatimRecord> = z.strictObject({
  id: ID,
  trigger: z.string(),
  essence: z.string(),
  tags: z.array(z.string()),
  aliases: z.array(z.string()),
  moral_weight: z.number().min(0).max(9),
  label: z.string().nullable(),
  source: z.string(),
  said_at: TIMESTAMP,
  pinned_at: TIMESTAMP,
})

export const RemovedRecordSchema: z.ZodType<RemovedRecord> = z.strictObject({
  id: ID,
  trigger: z.string(),
  removed_at: TIMESTAMP,
  reason: z.string(),
  source: z.string(),
})

interface CoreFile {
  format: typeof FORMAT_CORE
  version: number
  records: MemoryRecord[]
}

interface LongFile {
  format: typeof FORMAT_LONG
  version: number
  records: LongRecord[]
}

interface ArchiveEnvelope {
  format: typeof FORMAT_ARCHIVE
  version: number
  verbatim: VerbatimRecord[]
  cold: ColdRecord[]
  removed: RemovedRecord[]
}

const CoreFileSchema: z.ZodType<CoreFile> = z.strictObject({
  format: z.literal(FORMAT_CORE),
  version: z.literal(FILE_VERSION),
  records: z.array(MemoryRecordSchema),
})

const LongFileSchema: z.ZodType<LongFile> = z.strictObject({
  format: z.literal(FORMAT_LONG),
  version: z.literal(FILE_VERSION),
  records: z.array(LongRecordSchema),
})

const ArchiveFileSchema: z.ZodType<ArchiveEnvelope> = z.strictObject({
  format: z.literal(FORMAT_ARCHIVE),
  version: z.literal(FILE_VERSION),
  verbatim: z.array(VerbatimRecordSchema),
  cold: z.array(ColdRecordSchema),
  removed: z.array(RemovedRecordSchema),
})

function hasKey(value: unknown, key: string): boolean {
  return typeof value === 'object' && value !== null && Object.prototype.hasOwnProperty.call(value, key)
}

/** Версия 0 — формы, которые писали загрузчики до появления версий. */
function isLegacyShape(value: unknown, format: string): boolean {
  if (Array.isArray(value)) return true
  if (typeof value !== 'object' || value === null) return false
  if (hasKey(value, 'format')) return false
  if (format === FORMAT_ARCHIVE) {
    return hasKey(value, 'verbatim') || hasKey(value, 'cold') || hasKey(value, 'removed')
  }
  return Array.isArray((value as { records?: unknown }).records)
}

function detectVersion(value: unknown, format: string, path: string): number {
  if (isLegacyShape(value, format)) return LEGACY_VERSION
  const envelope = (value ?? {}) as { format?: unknown; version?: unknown }
  if (envelope.format !== format) {
    throw new MemoryFileError(`${path}: формат файла «${String(envelope.format)}», ожидался «${format}»`)
  }
  const version = envelope.version
  if (!Number.isInteger(version) || Number(version) < 0) {
    throw new MemoryFileError(`${path}: номер версии — целое неотрицательное число, получено «${String(version)}»`)
  }
  return Number(version)
}

interface StepContext {
  nowIso: string
  path: string
}

type Migration = (value: unknown, format: string, context: StepContext) => unknown

function legacyRecords(value: unknown, format: string, path: string): unknown[] {
  if (Array.isArray(value)) return value
  const records = (value as { records?: unknown })?.records
  if (Array.isArray(records)) return records
  throw new MemoryFileError(`${path}: файл версии ${LEGACY_VERSION} без массива записей`)
}

/**
 * Шаги миграции. Шаг N превращает файл версии N в файл версии N+1; шаг сам
 * поднимает `version` в теле. Новый шаг добавляется сюда же и проверяется тестом.
 */
const STEPS: Readonly<Record<number, Migration>> = {
  0: (value, format, context) => {
    if (format === FORMAT_ARCHIVE) {
      return { format, version: 1, ...migrateArchive(value) }
    }
    const records = legacyRecords(value, format, context.path)
    if (format === FORMAT_LONG) {
      return { format, version: 1, records: migrateLong(records) }
    }
    return { format, version: 1, records: migrate(records, context.nowIso).records }
  },
}

export interface Upgraded {
  body: unknown
  /** Файл был записан старой сборкой: после чтения его стоит перезаписать. */
  changed: boolean
}

/** Достраивает файл до текущей версии по шагам. Выше текущей — отказ. */
export function upgradeFile(value: unknown, format: string, path: string, nowIso: string): Upgraded {
  let detected = detectVersion(value, format, path)
  if (detected > FILE_VERSION) {
    throw new MemoryFileError(`${path}: файл версии ${detected}, эта сборка понимает до ${FILE_VERSION} — `
      + 'отказ вместо тихой перезаписи; обнови сборку или восстанови файл из бэкапа')
  }
  let body: unknown = value
  while (detected < FILE_VERSION) {
    const step = STEPS[detected]
    if (step === undefined) {
      throw new MemoryFileError(`${path}: нет шага миграции с версии ${detected} к ${detected + 1}`)
    }
    body = step(body, format, { nowIso, path })
    detected += 1
    const written = Number((body as { version?: unknown })?.version)
    if (written !== detected) {
      throw new MemoryFileError(`${path}: шаг миграции не поднял номер версии до ${detected}`)
    }
  }
  return { body, changed: detectVersion(value, format, path) !== FILE_VERSION }
}

function validate<T>(schema: z.ZodType<T>, body: unknown, path: string): T {
  const result = schema.safeParse(body)
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : 'корень'}: ${issue.message}`)
      .join('; ')
    throw new MemoryFileError(`${path}: файл не соответствует схеме версии ${FILE_VERSION} — ${issues}`)
  }
  return result.data
}

export interface FileRead<T> {
  value: T
  changed: boolean
}

/** Один читатель на файл: версия, миграция, проверка схемы. */
export function readCoreFile(parsed: unknown, path: string, nowIso: string): FileRead<MemoryRecord[]> {
  if (parsed === undefined) return { value: [], changed: false }
  const upgraded = upgradeFile(parsed, FORMAT_CORE, path, nowIso)
  return { value: validate(CoreFileSchema, upgraded.body, path).records, changed: upgraded.changed }
}

export function readLongFile(parsed: unknown, path: string, nowIso: string): FileRead<LongRecord[]> {
  if (parsed === undefined) return { value: [], changed: false }
  const upgraded = upgradeFile(parsed, FORMAT_LONG, path, nowIso)
  return { value: validate(LongFileSchema, upgraded.body, path).records, changed: upgraded.changed }
}

export function readArchiveFile(parsed: unknown, path: string, nowIso: string): FileRead<ArchiveFile> {
  if (parsed === undefined) return { value: { verbatim: [], cold: [], removed: [] }, changed: false }
  const upgraded = upgradeFile(parsed, FORMAT_ARCHIVE, path, nowIso)
  const file = validate(ArchiveFileSchema, upgraded.body, path)
  return {
    value: { verbatim: file.verbatim, cold: file.cold, removed: file.removed },
    changed: upgraded.changed,
  }
}

/** Что пишется на диск: обёртка текущей версии, а не голый массив. */
export function coreFile(records: readonly MemoryRecord[]): CoreFile {
  return { format: FORMAT_CORE, version: FILE_VERSION, records: records.slice() }
}

export function longFile(records: readonly LongRecord[]): LongFile {
  return { format: FORMAT_LONG, version: FILE_VERSION, records: records.slice() }
}

export function archiveFile(archive: ArchiveFile): ArchiveEnvelope {
  return {
    format: FORMAT_ARCHIVE,
    version: FILE_VERSION,
    verbatim: archive.verbatim,
    cold: archive.cold,
    removed: archive.removed,
  }
}
