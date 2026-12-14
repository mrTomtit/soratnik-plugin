/**
 * Pure logic of the local memory store: normalization, upsert with duplicate
 * guard, eviction by usefulness, compression that keeps decision causes, and a
 * layered search across four tiers:
 *
 *   core     — кратковременная память, сжатые события, 400 записей
 *   verbatim — архивный сегмент «дословно»: только по прямому указанию
 *   long     — дальняя память, вытесненное из core, 1500 записей
 *   cold     — архивный сегмент «холодное»: вытесненное из дальней
 *
 * Imports nothing from DSH, so it is unit-testable with plain Node.
 */

// Нумерация — не деталь хранилища, а одно правило на все слои (см. ids.ts).
import { nextVerbatimId, nextWorkerId } from './ids.ts'

/** Type of a record: a fact, a decision, a rule or a prohibition. */
export type RecordKind = 'факт' | 'решение' | 'правило' | 'запрет' | 'вывод'

export const KINDS: readonly RecordKind[] = ['факт', 'решение', 'правило', 'запрет', 'вывод']

/** Whose formulation the stored text is: the operator's own words or the agent's paraphrase. */
export type FormulatedBy = 'operator' | 'agent' | 'unknown'

export interface MemoryRecord {
  id: number
  trigger: string
  essence: string
  tags: string[]
  aliases: string[]
  moral_weight: number
  kind: RecordKind
  /** Closed-vocabulary label: what the record is about (labels.json in the data dir). */
  label: string | null
  cause: string | null
  evidence: number[]
  /** Ids this record replaces: the old ones are kept, marked as superseded. */
  supersedes: number[]
  /** Id of the record that replaced this one; null while the record is current. */
  superseded_by: number | null
  /**
   * Why this inference no longer holds: its basis was superseded or vanished.
   * Set by the apparatus when the basis dies, never by the agent's will (r20).
   */
  stale_reason: string | null
  /** Id of the record this fact confirms; null when it is not a confirmation. */
  confirm_id: number | null
  source: string
  formulated_by: FormulatedBy
  session: string | null
  said_at: string
  created_at: string
  updated_at: string
  hits: number
  pinned: boolean
}

export interface NewRecord {
  trigger: string
  essence: string
  moral_weight: number
  tags?: string[]
  aliases?: string[]
  kind?: RecordKind | string
  label?: string | null
  cause?: string
  evidence?: number[]
  supersedes?: number[]
  confirm_id?: number | null
  source?: string
  formulated_by?: FormulatedBy | string
  session?: string
  pinned?: boolean
}

/** Compressed residue of an evicted record, kept in the far tier. */
export interface LongRecord {
  id: number
  trigger: string
  essence: string
  moral_weight: number
  kind: RecordKind
  label: string | null
  cause: string | null
  evidence: number[]
  supersedes: number[]
  superseded_by: number | null
  stale_reason: string | null
  confirm_id: number | null
  source: string
  said_at: string
  created_at: string
  archived_at: string
  tags: string[]
  aliases: string[]
}

/** Oldest, weakest residue of the far tier: the bottom of the hierarchy. */
export interface ColdRecord {
  id: number
  trigger: string
  essence: string
  moral_weight: number
  kind: RecordKind
  label: string | null
  cause: string | null
  evidence: number[]
  supersedes: number[]
  superseded_by: number | null
  stale_reason: string | null
  confirm_id: number | null
  source: string
  said_at: string
  created_at: string
  archived_at: string
  frozen_at: string
  tags: string[]
  aliases: string[]
  /** Пометка автора архива (например, «тестовая проба»); показывается при явном чтении. */
  note?: string | null
}

/** Exact text the operator ordered to remember: never compressed, never evicted. */
export interface VerbatimRecord {
  id: number
  trigger: string
  essence: string
  tags: string[]
  aliases: string[]
  moral_weight: number
  label: string | null
  source: string
  said_at: string
  pinned_at: string
}

/** Shape of the archive file: two segments with different guarantees. */
export interface ArchiveFile {
  verbatim: VerbatimRecord[]
  cold: ColdRecord[]
  removed: RemovedRecord[]
}

/** Tombstone of a removed verbatim: the text is gone, the fact of removal stays. */
export interface RemovedRecord {
  id: number
  trigger: string
  removed_at: string
  reason: string
  source: string
}

export type Layer = 'core' | 'verbatim' | 'long' | 'cold'

export const LAYER_LABELS: Record<Layer, string> = {
  core: 'кратковременная',
  verbatim: 'verbatim',
  long: 'дальняя',
  cold: 'cold',
}


/** Suffixes stripped to compare Russian inflected forms; longest first. */
const SUFFIXES: readonly string[] = [
  'иями', 'ями', 'ами', 'ов', 'ев', 'ей', 'ой', 'ий', 'ый', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
  'ам', 'ям', 'ах', 'ях', 'ом', 'ем', 'ую', 'юю', 'ия', 'ии', 'ья', 'ье',
  'а', 'я', 'ы', 'и', 'е', 'о', 'у', 'ю', 'ь',
]

/** A trigger whose stems overlap a stored one this much is reported as a duplicate. */
export const DUPLICATE_THRESHOLD = 0.6

/**
 * Two triggers that reduce to the same key are the same record only when they
 * also read almost identically. Otherwise one would silently overwrite the
 * other: "Первый факт" and "Факт В" collapse to the same stems.
 */
export const SAME_RECORD_THRESHOLD = 0.9

/** Search output keeps this many characters of the essence; memory_get returns all. */
export const LIST_ESSENCE_CHARS = 120


/** Lowercase and fold ё, so "ещё" and "еще" are one word. */
export function normalize(text: string): string {
  return String(text ?? '').toLowerCase().replace(/ё/g, 'е')
}

/** Split text into letters/digits words. */
export function tokens(text: string): string[] {
  return normalize(text).split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0)
}

/** Crude Russian stem: strip the longest known suffix while 4+ letters remain. */
export function stem(token: string): string {
  if (token.length <= 4) return token
  for (const suffix of SUFFIXES) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 4) {
      return token.slice(0, token.length - suffix.length)
    }
  }
  return token
}

export function stems(text: string): string[] {
  return tokens(text).map(stem)
}

/** Words too common to identify a record: they must never create a hit. */
const STOP_WORDS = new Set([
  'в', 'во', 'и', 'с', 'со', 'на', 'по', 'не', 'о', 'об', 'у', 'к', 'за', 'из', 'от', 'до',
  'для', 'при', 'что', 'как', 'это', 'чем', 'или', 'а', 'но', 'же', 'бы', 'ли', 'the', 'a', 'an', 'of', 'to', 'in', 'is',
  // Pronouns and question words: they identify the speaker, not the record.
  'я', 'ты', 'вы', 'мы', 'он', 'она', 'оно', 'они', 'меня', 'мне', 'тебя', 'тебе', 'нас', 'нам',
  'вас', 'вам', 'себя', 'свой', 'своя', 'свои', 'мой', 'моя', 'мои', 'твой', 'твоя', 'твои',
  'наш', 'наша', 'наши', 'ваш', 'ваша', 'ваши', 'кто', 'кого', 'кому', 'где', 'когда', 'почему',
  'зачем', 'этот', 'эта', 'эти', 'тот', 'та', 'те', 'его', 'ее', 'их', 'им', 'ней', 'нем',
])

/** Stems that identify content: stop words dropped. */
export function contentStems(text: string): string[] {
  return stems(text).filter((token) => token.length > 0 && !STOP_WORDS.has(token))
}

/** Identity of a record: its trigger reduced to content stems, so repeated wording matches. */
export function recordKey(trigger: string): string {
  return contentStems(trigger).join(' ')
}

function commonPrefix(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let index = 0
  while (index < limit && a[index] === b[index]) index++
  return index
}

/** Whether two stems plausibly mean the same word. */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true
  if (commonPrefix(a, b) >= 6) return true
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  // A short query word may prefix an inflected form ("ключ" / "ключи"), but a
  // stretch of four or more extra letters means a different word ("пере" / "пересобран").
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3
}

export function countHits(queryStems: readonly string[], recordStems: readonly string[]): number {
  let hits = 0
  for (const queryStem of queryStems) {
    if (recordStems.some((recordStem) => sameWord(queryStem, recordStem))) hits++
  }
  return hits
}

export function clampWeight(value: unknown): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.max(0, Math.min(9, Math.round(number * 10) / 10))
}

export function cleanKind(value: unknown, fallback: RecordKind = 'факт'): RecordKind {
  const text = String(value ?? '').trim().toLowerCase()
  return (KINDS as readonly string[]).includes(text) ? text as RecordKind : fallback
}

/** Trim a label; null when empty. Membership in the closed vocabulary is checked by the tool layer. */
export function cleanLabel(value: unknown): string | null {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 64)
  return text.length > 0 ? text : null
}

export function cleanSource(value: unknown, fallback = 'operator'): string {
  const text = String(value ?? '').trim().slice(0, 64)
  return text.length > 0 ? text : fallback
}

export function cleanFormulatedBy(value: unknown, fallback: FormulatedBy = 'unknown'): FormulatedBy {
  const text = String(value ?? '').trim().toLowerCase()
  return text === 'operator' || text === 'agent' || text === 'unknown' ? text : fallback
}

export function cleanCause(value: unknown): string | null {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
  return text.length > 0 ? text : null
}

/** Trim, deduplicate and cap tags at three short words. */
export function cleanTags(value: unknown): string[] {
  const source = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(',') : []
  const tags: string[] = []
  for (const raw of source) {
    const tag = String(raw ?? '').trim().toLowerCase().slice(0, 32)
    if (tag.length > 0 && !tags.includes(tag)) tags.push(tag)
    if (tags.length === 3) break
  }
  return tags
}

/** Synonyms of a trigger: free phrases the agent may ask the record by. */
export function cleanAliases(value: unknown): string[] {
  const source = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(',') : []
  const aliases: string[] = []
  for (const raw of source) {
    const alias = String(raw ?? '').trim().toLowerCase().slice(0, 48)
    if (alias.length > 0 && !aliases.includes(alias)) aliases.push(alias)
    if (aliases.length === 6) break
  }
  return aliases
}

/**
 * Upgrade records written by older versions: add kind, cause, provenance, tags,
 * hits, updated_at; drop attitude. Legacy records are marked as such, because
 * their origin was never captured.
 */
export function migrate(records: readonly unknown[], nowIso: string): { records: MemoryRecord[]; changed: boolean } {
  let changed = false
  let nextId = 0
  const migrated = records.map((raw) => {
    const source = (raw ?? {}) as Record<string, unknown>
    const id = Number.isInteger(source.id) ? Number(source.id) : -1
    const createdAt = String(source.created_at ?? nowIso)
    const record: MemoryRecord = {
      id: id >= 0 ? id : nextId,
      trigger: String(source.trigger ?? ''),
      essence: String(source.essence ?? ''),
      tags: cleanTags(source.tags),
      aliases: cleanAliases(source.aliases),
      moral_weight: clampWeight(source.moral_weight),
      kind: cleanKind(source.kind),
      label: cleanLabel(source.label),
      cause: cleanCause(source.cause),
      evidence: Array.isArray(source.evidence)
        ? (source.evidence as unknown[]).map(Number).filter((id) => Number.isInteger(id) && id >= 0)
        : [],
      supersedes: Array.isArray(source.supersedes)
        ? (source.supersedes as unknown[]).map(Number).filter((id) => Number.isInteger(id) && id >= 0)
        : [],
      superseded_by: Number.isInteger(source.superseded_by) ? Number(source.superseded_by) : null,
      stale_reason: typeof source.stale_reason === 'string' ? source.stale_reason : null,
      confirm_id: Number.isInteger(source.confirm_id) ? Number(source.confirm_id) : null,
      source: cleanSource(source.source, 'legacy'),
      formulated_by: cleanFormulatedBy(source.formulated_by, 'unknown'),
      session: source.session === undefined || source.session === null ? null : String(source.session).slice(0, 120),
      said_at: String(source.said_at ?? createdAt),
      created_at: createdAt,
      updated_at: String(source.updated_at ?? createdAt),
      hits: Number.isInteger(source.hits) ? Number(source.hits) : 0,
      pinned: source.pinned === true,
    }
    nextId = Math.max(nextId, record.id) + 1
    if (id !== record.id
      || 'attitude' in source
      || source.kind === undefined
      || source.label === undefined
      || source.cause === undefined
      || source.evidence === undefined
      || source.supersedes === undefined
      || source.superseded_by === undefined
      || source.stale_reason === undefined
      || source.confirm_id === undefined
      || source.source === undefined
      || source.formulated_by === undefined
      || source.said_at === undefined
      || source.updated_at === undefined
      || !Array.isArray(source.tags)
      || !Array.isArray(source.aliases)
      || !Number.isInteger(source.hits)
      || typeof source.pinned !== 'boolean') changed = true
    return record
  })
  return { records: migrated, changed }
}

/**
 * Идентификаторы в дальней памяти появились позже: недостающие достраиваются.
 * Модуль не знает про версии файлов — это шаг миграции (см. schema.ts).
 */
export function migrateLong(raw: readonly unknown[]): LongRecord[] {
  let nextId = 1
  return raw.map((item) => {
    const source = (item ?? {}) as Record<string, unknown>
    const record: LongRecord = {
      id: Number.isInteger(source.id) ? Number(source.id) : nextId,
      trigger: String(source.trigger ?? ''),
      essence: String(source.essence ?? ''),
      moral_weight: clampWeight(source.moral_weight),
      kind: cleanKind(source.kind),
      label: cleanLabel(source.label),
      cause: cleanCause(source.cause),
      evidence: Array.isArray(source.evidence)
        ? (source.evidence as unknown[]).map(Number).filter((id) => Number.isInteger(id))
        : [],
      supersedes: Array.isArray(source.supersedes)
        ? (source.supersedes as unknown[]).map(Number).filter((id) => Number.isInteger(id))
        : [],
      superseded_by: Number.isInteger(source.superseded_by) ? Number(source.superseded_by) : null,
      stale_reason: typeof source.stale_reason === 'string' ? source.stale_reason : null,
      confirm_id: Number.isInteger(source.confirm_id) ? Number(source.confirm_id) : null,
      source: cleanSource(source.source, 'legacy'),
      said_at: String(source.said_at ?? source.created_at ?? source.archived_at ?? ''),
      created_at: String(source.created_at ?? source.archived_at ?? ''),
      archived_at: String(source.archived_at ?? source.created_at ?? ''),
      tags: cleanTags(source.tags),
      aliases: cleanAliases(source.aliases),
    }
    nextId = Math.max(nextId, record.id) + 1
    return record
  })
}

/** Холодная писалась без части полей (tags, aliases, stale_reason) — достраиваем. */
export function migrateCold(raw: readonly unknown[]): ColdRecord[] {
  return raw.map((item) => {
    const source = (item ?? {}) as Record<string, unknown>
    const archivedAt = String(source.archived_at ?? source.created_at ?? '')
    const record: ColdRecord = {
      id: Number.isInteger(source.id) ? Number(source.id) : 0,
      trigger: String(source.trigger ?? ''),
      essence: String(source.essence ?? ''),
      moral_weight: clampWeight(source.moral_weight),
      kind: cleanKind(source.kind),
      label: cleanLabel(source.label),
      cause: cleanCause(source.cause),
      evidence: Array.isArray(source.evidence)
        ? (source.evidence as unknown[]).map(Number).filter((id) => Number.isInteger(id))
        : [],
      supersedes: Array.isArray(source.supersedes)
        ? (source.supersedes as unknown[]).map(Number).filter((id) => Number.isInteger(id))
        : [],
      superseded_by: Number.isInteger(source.superseded_by) ? Number(source.superseded_by) : null,
      stale_reason: typeof source.stale_reason === 'string' ? source.stale_reason : null,
      confirm_id: Number.isInteger(source.confirm_id) ? Number(source.confirm_id) : null,
      source: cleanSource(source.source, 'legacy'),
      said_at: String(source.said_at ?? archivedAt),
      created_at: String(source.created_at ?? archivedAt),
      archived_at: archivedAt,
      frozen_at: String(source.frozen_at ?? archivedAt),
      tags: cleanTags(source.tags),
      aliases: cleanAliases(source.aliases),
      note: typeof source.note === 'string' ? source.note : null,
    }
    return record
  })
}

/**
 * Архив до появления версий: голый массив (только холодные) или объект с тремя
 * сегментами. Старые записи дословных и удалённых достраиваются здесь, а не в
 * загрузчике, — иначе загрузчик молча правил бы данные при каждом чтении.
 */
export function migrateArchive(parsed: unknown): ArchiveFile {
  if (Array.isArray(parsed)) {
    return { verbatim: [], cold: migrateCold(parsed), removed: [] }
  }
  const source = (parsed ?? {}) as Partial<ArchiveFile>
  return {
    verbatim: Array.isArray(source.verbatim)
      ? (source.verbatim as unknown[]).map((item) => {
        const raw = (item ?? {}) as Record<string, unknown>
        const record: VerbatimRecord = {
          id: Number(raw.id) || 0,
          trigger: String(raw.trigger ?? ''),
          essence: String(raw.essence ?? ''),
          tags: cleanTags(raw.tags),
          aliases: cleanAliases(raw.aliases),
          moral_weight: clampWeight(raw.moral_weight),
          label: cleanLabel(raw.label),
          source: cleanSource(raw.source, 'legacy'),
          said_at: String(raw.said_at ?? raw.pinned_at ?? ''),
          pinned_at: String(raw.pinned_at ?? ''),
        }
        return record
      })
      : [],
    cold: Array.isArray(source.cold) ? migrateCold(source.cold as unknown[]) : [],
    removed: Array.isArray(source.removed)
      ? (source.removed as unknown[]).map((item) => {
        const raw = (item ?? {}) as Record<string, unknown>
        const record: RemovedRecord = {
          id: Number(raw.id) || 0,
          trigger: String(raw.trigger ?? ''),
          removed_at: String(raw.removed_at ?? ''),
          reason: String(raw.reason ?? ''),
          source: cleanSource(raw.source, 'operator'),
        }
        return record
      })
      : [],
  }
}

/** Overlap of two triggers' stems, 0..1; used only to warn about near-duplicates. */
export function triggerSimilarity(left: string, right: string): number {
  const a = new Set(stems(left))
  const b = new Set(stems(right))
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const stem of a) if (b.has(stem)) shared++
  return shared / Math.max(a.size, b.size)
}

export interface Similar {
  id: number
  trigger: string
  ratio: number
}

export interface UpsertResult {
  records: MemoryRecord[]
  action: 'added' | 'updated' | 'refused'
  /** Id записи, которую в итоге записали (новая или обновлённая) — нужен для маркеров в других слоях. */
  writtenId?: number
  reason?: 'duplicate' | 'limit' | 'weak' | 'verbatim' | 'cause' | 'key' | 'evidence' | 'derived' | 'supersede' | 'confirm'
  similar?: Similar
  evicted: MemoryRecord[]
  /** Inferences this write made stale, because their basis was superseded. */
  staled?: number[]
}

/**
 * A вывод dies with its basis (r20). When a record is superseded, every
 * inference that rests on it is marked stale by the apparatus itself: this is
 * not the agent remembering to tidy up, it is the store refusing to keep
 * serving a conclusion whose premise is gone.
 */
export function markStaleInferences(
  records: readonly MemoryRecord[],
  basisIds: readonly number[],
  byId: number,
): { records: MemoryRecord[]; staled: number[] } {
  if (basisIds.length === 0) return { records: [...records], staled: [] }
  const dead = new Set(basisIds)
  const staled: number[] = []
  const next = records.map((record) => {
    if (record.kind !== 'вывод' || record.stale_reason !== null || record.superseded_by !== null) return record
    const hit = record.evidence.find((refId) => dead.has(refId))
    if (hit === undefined) return record
    staled.push(record.id)
    return { ...record, stale_reason: `основание #${hit} отменено (#${byId})` }
  })
  return { records: next, staled }
}

/**
 * Apparatus check at load: an inference whose basis is missing or retired no
 * longer holds, whatever the agent would prefer to believe. Runs on every load,
 * so a stale вывод cannot be resurrected by editing files by hand.
 */
export function sweepStale(
  records: readonly MemoryRecord[],
): { records: MemoryRecord[]; changed: boolean; staled: number[] } {
  const byId = new Map(records.map((record) => [record.id, record]))
  const staled: number[] = []
  const next = records.map((record) => {
    if (record.kind !== 'вывод' || record.stale_reason !== null || record.superseded_by !== null) return record
    for (const refId of record.evidence) {
      const ref = byId.get(refId)
      if (ref === undefined) {
        staled.push(record.id)
        return { ...record, stale_reason: `основание #${refId} отсутствует` }
      }
      if (ref.superseded_by !== null) {
        staled.push(record.id)
        return { ...record, stale_reason: `основание #${refId} отменено (#${ref.superseded_by})` }
      }
    }
    return record
  })
  return { records: next, changed: staled.length > 0, staled }
}

/**
 * Сверка выводов по всей иерархии: основание ищется в core, дальней и cold, а не
 * только там, где лежит вывод. Идентичность записи при переезде сохраняется —
 * id не меняется, поэтому номер основания действителен в любом слое.
 *
 * `aliveIds` — номера, которые живы вне этих трёх слоёв: перенесённая в
 * дословные запись сохраняет свой номер, и вывод по ней не должен гаснуть.
 */
export function sweepStaleLayers(
  core: readonly MemoryRecord[],
  long: readonly LongRecord[],
  cold: readonly ColdRecord[],
  aliveIds: ReadonlySet<number> = new Set(),
): { core: MemoryRecord[]; long: LongRecord[]; cold: ColdRecord[]; changed: number } {
  const byId = new Map<number, MemoryRecord | LongRecord | ColdRecord>()
  for (const record of core) byId.set(record.id, record)
  for (const record of long) if (!byId.has(record.id)) byId.set(record.id, record)
  for (const record of cold) if (!byId.has(record.id)) byId.set(record.id, record)
  let changed = 0
  const mark = <T extends { kind: string; stale_reason: string | null; superseded_by: number | null; evidence: readonly number[] }>(record: T): T => {
    if (record.kind !== 'вывод' || record.stale_reason !== null || record.superseded_by !== null) return record
    for (const refId of record.evidence) {
      const ref = byId.get(refId)
      if (ref === undefined) {
        if (aliveIds.has(refId)) continue
        changed++
        return { ...record, stale_reason: `основание #${refId} отсутствует` } as T
      }
      if (ref.superseded_by !== null) {
        changed++
        return { ...record, stale_reason: `основание #${refId} отменено (#${ref.superseded_by})` } as T
      }
    }
    return record
  }
  return {
    core: core.map(mark),
    long: long.map(mark),
    cold: cold.map(mark),
    changed,
  }
}

/** Add a record, or replace the one whose trigger normalizes to the same key. */
export function upsert(
  records: readonly MemoryRecord[],
  input: NewRecord,
  nowIso: string,
  maxRecords: number,
  decayPerDay = 0.2,
  force = false,
  unsupersede = false,
  workerIds: readonly number[] = [],
  /** Основания вне рабочей памяти (дальняя и холодная): id → вид и отмена. */
  externalBasis: ReadonlyMap<number, { kind: string; superseded_by: number | null }> = new Map(),
): UpsertResult {
  const trigger = String(input.trigger ?? '').trim()
  const essence = String(input.essence ?? '').trim()
  if (trigger.length === 0 || essence.length === 0) throw new Error('trigger and essence are required')

  // Вид не передан — значит правка не заявляет новый вид: старый сохраняется.
  // Иначе «поправь формулировку» без kind молча превращало решение в факт.
  const statedKind = input.kind !== undefined
  const kind = cleanKind(input.kind)
  const cause = cleanCause(input.cause)
  // A decision without a stated cause is an unexplained order six months later.
  if (kind === 'решение' && cause === null) {
    return { records: [...records], action: 'refused', reason: 'cause', evicted: [] }
  }
  const evidence = Array.isArray(input.evidence)
    ? input.evidence.map(Number).filter((id) => Number.isInteger(id) && id >= 0)
    : []
  // An inference is only allowed on top of stated records, never on another inference.
  if (kind === 'вывод') {
    if (evidence.length === 0) return { records: [...records], action: 'refused', reason: 'evidence', evicted: [] }
    for (const refId of evidence) {
      const ref = records.find((record) => record.id === refId)
      // Основание может жить в дальней или холодной памяти: id сохраняется при
      // переезде, поэтому ссылка на вытесненную запись действительна.
      const external = ref === undefined ? externalBasis.get(refId) : undefined
      const kindOf = ref?.kind ?? external?.kind
      const supersededBy = ref === undefined ? external?.superseded_by ?? null : ref.superseded_by
      if (kindOf === undefined || kindOf === 'вывод' || supersededBy !== null) {
        return { records: [...records], action: 'refused', reason: 'evidence', evicted: [] }
      }
    }
  }
  const supersedes = Array.isArray(input.supersedes)
    ? input.supersedes.map(Number).filter((id) => Number.isInteger(id) && id >= 0)
    : []
  // Only a stated record can replace another; an inference may not retire a fact.
  if (supersedes.length > 0 && kind === 'вывод') {
    return { records: [...records], action: 'refused', reason: 'supersede', evicted: [] }
  }
  for (const targetId of supersedes) {
    if (!records.some((record) => record.id === targetId)) {
      return { records: [...records], action: 'refused', reason: 'supersede', evicted: [] }
    }
  }
  const confirmId = Number.isInteger(input.confirm_id) ? Number(input.confirm_id) : null
  if (confirmId !== null && !records.some((record) => record.id === confirmId)) {
    return { records: [...records], action: 'refused', reason: 'confirm', evicted: [] }
  }

  const tags = cleanTags(input.tags)
  const aliases = cleanAliases(input.aliases)
  const clean: NewRecord = {
    trigger,
    essence,
    tags,
    aliases,
    moral_weight: clampWeight(input.moral_weight),
    kind,
    label: cleanLabel(input.label) ?? undefined,
    cause: cause ?? undefined,
    evidence,
    confirm_id: confirmId,
    source: cleanSource(input.source),
    formulated_by: cleanFormulatedBy(input.formulated_by, 'agent'),
    session: input.session,
  }
  const wanted = recordKey(clean.trigger)
  const existing = records.findIndex((record) => recordKey(record.trigger) === wanted)
  const sameRecord = existing >= 0
    && (normalize(records[existing].trigger) === normalize(trigger)
      || triggerSimilarity(records[existing].trigger, trigger) >= SAME_RECORD_THRESHOLD)

  // Same stems, different wording: replacing would silently eat one of the two.
  if (existing >= 0 && !sameRecord && !force) {
    return {
      records: [...records],
      action: 'refused',
      reason: 'key',
      evicted: [],
      similar: { id: records[existing].id, trigger: records[existing].trigger, ratio: triggerSimilarity(records[existing].trigger, trigger) },
    }
  }

  // An inference never overwrites a stated record: that would turn opinion into fact.
  if (existing >= 0 && kind === 'вывод' && records[existing].kind !== 'вывод') {
    return { records: [...records], action: 'refused', reason: 'derived', evicted: [] }
  }

  if (sameRecord) {
    const current = records[existing]
    const updatedKind = statedKind ? kind : current.kind
    const updatedCause = clean.cause ?? (updatedKind === 'решение' ? current.cause : null)
    const updatedEvidence = updatedKind === 'вывод'
      ? (Array.isArray(input.evidence) ? evidence : current.evidence)
      : []
    const mergedSupersedes = [...new Set([...current.supersedes, ...supersedes])]
    const next = records.map((record, index) => (index === existing
      ? {
        ...record,
        essence: clean.essence,
        tags: tags.length > 0 ? tags : record.tags,
        aliases: aliases.length > 0 ? aliases : record.aliases,
        // Правка без веса не меняет вес: отсутствие — это «не сказано», а не ноль.
        moral_weight: input.moral_weight === undefined ? record.moral_weight : clean.moral_weight,
        kind: updatedKind,
        label: input.label === undefined ? record.label : clean.label ?? null,
        cause: updatedCause,
        evidence: updatedEvidence,
        supersedes: mergedSupersedes,
        superseded_by: unsupersede ? null : record.superseded_by,
        confirm_id: input.confirm_id === undefined ? record.confirm_id : clean.confirm_id ?? null,
        source: clean.source ?? record.source,
        formulated_by: input.formulated_by === undefined
          ? record.formulated_by
          : cleanFormulatedBy(input.formulated_by, record.formulated_by),
        session: clean.session === undefined ? record.session : clean.session ?? null,
        // «Когда сказано» — история, а не отметка правки: правка её не двигает.
        pinned: input.pinned === undefined ? record.pinned : input.pinned === true,
        updated_at: nowIso,
      }
      : supersedes.includes(record.id) ? { ...record, superseded_by: current.id } : record))
    const staled = markStaleInferences(next, supersedes, current.id)
    const limited = enforceLimit(staled.records, maxRecords, nowIso, decayPerDay)
    void current
    if (limited.overflow) return { records: [...records], action: 'refused', reason: 'limit', evicted: [] }
    return { records: limited.records, action: 'updated', writtenId: current.id, evicted: limited.evicted, staled: staled.staled }
  }

  if (!force) {
    let best: Similar | undefined
    for (const record of records) {
      const ratio = triggerSimilarity(record.trigger, clean.trigger)
      if (ratio >= DUPLICATE_THRESHOLD && (best === undefined || ratio > best.ratio)) {
        best = { id: record.id, trigger: record.trigger, ratio }
      }
    }
    if (best !== undefined) return { records: [...records], action: 'refused', reason: 'duplicate', evicted: [], similar: best }
  }

  // Номер выдаёт один владелец: сюда приходят номера всех рабочих слоёв, а не
  // готовый порог — иначе правило считалось бы дважды и могло разъехаться.
  const id = nextWorkerId([...records.map((record) => record.id), ...workerIds])
  const next = [...records.map((record) => (supersedes.includes(record.id)
    ? { ...record, superseded_by: id }
    : record)), {
    id,
    trigger: clean.trigger,
    essence: clean.essence,
    tags,
    aliases,
    moral_weight: clean.moral_weight,
    kind: kind,
    label: clean.label ?? null,
    cause: cause,
    evidence,
    supersedes,
    superseded_by: null,
    stale_reason: null,
    confirm_id: clean.confirm_id ?? null,
    source: cleanSource(input.source),
    formulated_by: cleanFormulatedBy(input.formulated_by, 'agent'),
    session: input.session === undefined || input.session === null ? null : String(input.session).slice(0, 120),
    said_at: nowIso,
    created_at: nowIso,
    updated_at: nowIso,
    hits: 0,
    pinned: input.pinned === true,
  }]
  const staled = markStaleInferences(next, supersedes, id)
  const limited = enforceLimit(staled.records, maxRecords, nowIso, decayPerDay)
  const pinnedCount = next.filter((record) => record.pinned).length
  if (limited.overflow || pinnedCount >= maxRecords) {
    return { records: [...records], action: 'refused', reason: 'limit', evicted: [] }
  }
  if (limited.evicted.some((record) => record.id === id)) {
    return { records: [...records], action: 'refused', reason: 'weak', evicted: [] }
  }
  return { records: limited.records, action: 'added', writtenId: id, evicted: limited.evicted, staled: staled.staled }
}

export interface LimitResult {
  records: MemoryRecord[]
  evicted: MemoryRecord[]
  overflow: boolean
}

/** Usefulness: weight, plus repeated finds, minus staleness. */
export function usefulness(record: MemoryRecord, nowIso: string, decayPerDay = 0.2): number {
  const now = Date.parse(nowIso) || Date.now()
  const touched = Date.parse(record.updated_at || record.created_at) || now
  const ageDays = Math.max(0, (now - touched) / 86_400_000)
  return record.moral_weight + 2 * record.hits - ageDays * decayPerDay
}

/** Keep at most `maxRecords`; pinned records are never evicted. */
export function enforceLimit(
  records: readonly MemoryRecord[],
  maxRecords: number,
  nowIso: string,
  decayPerDay = 0.2,
): LimitResult {
  if (records.length <= maxRecords) return { records: [...records], evicted: [], overflow: false }
  const pinnedCount = records.filter((record) => record.pinned).length
  if (pinnedCount > maxRecords) return { records: [...records], evicted: [], overflow: true }
  const free = records.filter((record) => !record.pinned)
  const ranked = free.map((record) => ({
    record,
    value: usefulness(record, nowIso, decayPerDay),
    age: Date.parse(nowIso) - (Date.parse(record.updated_at || record.created_at) || 0),
  }))
  ranked.sort((a, b) => a.value - b.value || b.age - a.age)
  const keepFree = maxRecords - pinnedCount
  const dropCount = Math.max(0, free.length - keepFree)
  const dropped = new Set(ranked.slice(0, dropCount).map((entry) => entry.record.id))
  return {
    records: records.filter((record) => record.pinned || !dropped.has(record.id)),
    evicted: records.filter((record) => dropped.has(record.id)),
    overflow: false,
  }
}

/** Mark records as found, so eviction rewards what is actually retrieved. */
export function registerHits(records: readonly MemoryRecord[], ids: readonly number[]): MemoryRecord[] {
  if (ids.length === 0) return [...records]
  const seen = new Set(ids)
  return records.map((record) => (seen.has(record.id) ? { ...record, hits: record.hits + 1 } : record))
}

/** First sentence, hard-capped: the old behaviour, kept for short records. */
export function compactEssence(essence: string, limit = 120): string {
  const flat = String(essence ?? '').replace(/\s+/g, ' ').trim()
  const dot = flat.indexOf('. ')
  const sentence = dot >= 8 ? flat.slice(0, dot) : flat
  return sentence.length <= limit ? sentence : `${sentence.slice(0, limit - 1).trimEnd()}…`
}

const CAUSE_MARKERS = ['причин', 'потому что', 'поскольку', 'потому', 'из-за']

/** Split into sentences without losing the text: "а. б." -> ["а.", "б."]. */
export function sentences(text: string): string[] {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length === 0) return []
  return flat.split(/(?<=[.!?])\s+/).filter((part) => part.length > 0)
}

/**
 * Compression for the far tier: the gist plus, when the record is about a
 * decision, the sentence that carries its cause. Losing the cause turns a
 * decision into an unexplained order, so it is never cut while it fits.
 */
export function compactWithCause(essence: string, limit = 280): string {
  const parts = sentences(essence)
  if (parts.length === 0) return ''
  const kept = [parts[0]]
  for (const part of parts.slice(1)) {
    const lower = normalize(part)
    if (CAUSE_MARKERS.some((marker) => lower.includes(marker))) {
      kept.push(part)
      break
    }
  }
  const flat = kept.join(' ')
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`
}

export function compact(record: MemoryRecord, nowIso: string): Omit<LongRecord, 'id'> {
  return {
    trigger: record.trigger,
    essence: compactWithCause(record.essence),
    tags: [...record.tags],
    aliases: [...record.aliases],
    label: record.label,
    moral_weight: record.moral_weight,
    kind: record.kind,
    cause: record.cause,
    evidence: [...record.evidence],
    supersedes: [...record.supersedes],
    superseded_by: record.superseded_by,
    stale_reason: record.stale_reason,
    confirm_id: record.confirm_id,
    source: record.source,
    said_at: record.said_at,
    created_at: record.created_at,
    archived_at: nowIso,
  }
}

export interface LongMove {
  long: LongRecord[]
  overflow: LongRecord[]
}

function longScore(record: LongRecord, nowIso: string, decayPerDay = 0.2): number {
  const now = Date.parse(nowIso) || Date.now()
  const touched = Date.parse(record.archived_at || record.created_at) || now
  const ageDays = Math.max(0, (now - touched) / 86_400_000)
  return record.moral_weight - ageDays * decayPerDay
}

/**
 * Append evicted records in compressed form. Beyond the limit the weakest go to
 * the cold segment instead of being dropped: the far tier is a buffer, not a bin.
 */
export function appendLong(
  long: readonly LongRecord[],
  evicted: readonly MemoryRecord[],
  nowIso: string,
  maxRecords: number,
  decayPerDay = 0.2,
): LongMove {
  if (evicted.length === 0) return { long: [...long], overflow: [] }
  // Идентичность не меняется при переезде: id записи сохраняется, чтобы ссылки
  // evidence/supersedes оставались действительными и в дальней памяти.
  const added = evicted.map((record) => ({ id: record.id, ...compact(record, nowIso) }))
  const next = [...long, ...added]
  if (next.length <= maxRecords) return { long: next, overflow: [] }
  const ranked = [...next].sort((a, b) => longScore(a, nowIso, decayPerDay) - longScore(b, nowIso, decayPerDay))
  const dropCount = next.length - maxRecords
  const dropped = new Set(ranked.slice(0, dropCount).map((record) => record.id))
  return {
    long: next.filter((record) => !dropped.has(record.id)),
    overflow: next.filter((record) => dropped.has(record.id)),
  }
}

/**
 * Append to the cold segment. There is no automatic deletion anywhere in the
 * hierarchy: cold is the bottom, and it does not fall through.
 */
export function appendCold(
  cold: readonly ColdRecord[],
  overflow: readonly LongRecord[],
  nowIso: string,
): ColdRecord[] {
  if (overflow.length === 0) return [...cold]
  return [...cold, ...overflow.map((record) => ({
    // Идентичность сохраняется и при переезде в cold.
    id: record.id,
    trigger: record.trigger,
    essence: record.essence,
    moral_weight: record.moral_weight,
    kind: record.kind,
    cause: record.cause,
    evidence: [...record.evidence],
    supersedes: [...record.supersedes],
    superseded_by: record.superseded_by,
    stale_reason: record.stale_reason,
    confirm_id: record.confirm_id,
    source: record.source,
    said_at: record.said_at,
    created_at: record.created_at,
    archived_at: record.archived_at,
    label: record.label,
    frozen_at: nowIso,
    tags: [...record.tags],
    aliases: [...record.aliases],
  }))]
}

export interface VerbatimResult {
  verbatim: VerbatimRecord[]
  action: 'added' | 'updated'
}

/**
 * Remove one verbatim record on the operator's direct instruction. The reason
 * is mandatory and lands in the tombstone: a silent deletion is impossible, and
 * the fact that a thesis was dropped outlives the thesis itself.
 */
export function removeVerbatim(
  verbatim: readonly VerbatimRecord[],
  removed: readonly RemovedRecord[],
  id: number,
  reason: string,
  nowIso: string,
  source = 'operator',
): { verbatim: VerbatimRecord[]; removed: RemovedRecord[]; found: boolean; record: VerbatimRecord | null } {
  const record = verbatim.find((candidate) => candidate.id === id) ?? null
  if (record === null) return { verbatim: [...verbatim], removed: [...removed], found: false, record: null }
  return {
    verbatim: verbatim.filter((candidate) => candidate.id !== id),
    removed: [...removed, {
      id: record.id,
      trigger: record.trigger,
      removed_at: nowIso,
      reason,
      source,
    }],
    found: true,
    record,
  }
}

/** Exact text keeps whole: no compression, no clipping, no eviction. */
export function addVerbatim(
  verbatim: readonly VerbatimRecord[],
  input: { trigger: string; essence: string; moral_weight?: number; tags?: unknown; aliases?: unknown; label?: unknown; source?: unknown; session?: unknown },
  nowIso: string,
  workerIds: readonly number[] = [],
  tombstoneIds: readonly number[] = [],
  /** Номер переносимой записи: сохраняется, чтобы ссылки на неё не гасли. */
  keepId?: number,
): VerbatimResult {
  const trigger = String(input.trigger ?? '').trim()
  const essence = String(input.essence ?? '')
  if (trigger.length === 0 || essence.trim().length === 0) throw new Error('trigger and essence are required')
  const source = cleanSource(input.source)
  const key = recordKey(trigger)
  const existing = verbatim.findIndex((record) => recordKey(record.trigger) === key)
  if (existing >= 0) {
    const next = verbatim.map((record, index) => (index === existing
      ? {
        ...record,
        trigger,
        essence,
        tags: cleanTags(input.tags).length > 0 ? cleanTags(input.tags) : record.tags,
        aliases: cleanAliases(input.aliases).length > 0 ? cleanAliases(input.aliases) : record.aliases,
        moral_weight: input.moral_weight === undefined ? record.moral_weight : clampWeight(input.moral_weight),
        label: input.label === undefined ? record.label : cleanLabel(input.label),
        source,
        said_at: nowIso,
        pinned_at: nowIso,
      }
      : record))
    return { verbatim: next, action: 'updated' }
  }
  // Номер удалённой дословной остаётся при её следе: новая запись его не занимает.
  // Отсчёт — от базы блока и с учётом рабочих номеров — в одном месте (ids.ts).
  // Перенос из рабочей памяти сохраняет свой номер: иначе evidence/supersedes на
  // перенесённую запись указывали бы в пустоту, и вывод умирал бы на живом тексте.
  const id = keepId !== undefined && Number.isInteger(keepId) && keepId >= 0
    ? keepId
    : nextVerbatimId([...verbatim.map((record) => record.id), ...tombstoneIds], workerIds)
  return {
    verbatim: [...verbatim, {
      id,
      trigger,
      essence,
      tags: cleanTags(input.tags),
      aliases: cleanAliases(input.aliases),
      moral_weight: input.moral_weight === undefined ? 0 : clampWeight(input.moral_weight),
      label: cleanLabel(input.label),
      source,
      said_at: nowIso,
      pinned_at: nowIso,
    }],
    action: 'added',
  }
}

/**
 * Change only the label of one record: dates, session and hit count stay as
 * they were. A relabel is a filing decision about settled text, not a new
 * statement, so it must not make the record look freshly spoken or freshly
 * found — both `said_at` and `updated_at` drive eviction and audit.
 */
export function relabel(
  records: readonly MemoryRecord[],
  id: number,
  label: string | null,
): { records: MemoryRecord[]; previous: string | null; found: boolean } {
  let previous: string | null = null
  let found = false
  const next = records.map((record) => {
    if (record.id !== id) return record
    found = true
    previous = record.label
    return { ...record, label }
  })
  return { records: next, previous, found }
}
