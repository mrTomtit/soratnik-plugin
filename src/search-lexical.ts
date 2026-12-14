// Лексический метод поиска — реализация по умолчанию в распространяемой части.
//
// Это не механизм, а метод: как именно ищутся записи. Здесь он лексический —
// основы слов, веса полей, пороги. Оператор копии вправе заменить этот файл
// своим методом (векторным, гибридным, любым), сохранив контракт:
//   1. возвращать те же id и слой (SearchHit),
//   2. держать тот же контракт слоёв и порогов,
//   3. не писать в память.
// Механизм — вердикт и отсев — живёт отдельно (verdict.ts, index.ts).
import {
  contentStems,
  normalize,
  recordKey,
  sameWord,
  countHits,
  type Layer,
  type MemoryRecord,
  type VerbatimRecord,
  type LongRecord,
  type ColdRecord,
} from './store.ts'
/** Search priority: the nearer and the more protected the layer, the higher. */
const LAYER_BOOST: Record<Layer, number> = { core: 60, verbatim: 40, long: 15, cold: 0 }

/**
 * Порядок слоёв для ничьих: ближний слой выше. Алфавитный порядок тут не годится —
 * он ставит cold перед core, то есть мёртвый архив выше рабочей памяти.
 */
export const LAYER_PRIORITY: Record<Layer, number> = { core: 0, verbatim: 1, long: 2, cold: 3 }

/**
 * Ordinary search reaches the working memory only. Cold is the bottom of the
 * hierarchy: it stays on disk whole, but a casual "what did we decide" must not
 * pay for the oldest archive. Reaching it is a direct request (scope: cold).
 */
export const SEARCH_ORDER_DEFAULT: readonly Layer[] = ['core', 'verbatim', 'long']

/**
 * Raw overlap below this is noise, not a match: one common word in one essence
 * must not make a record look relevant. A trigger hit (20), an alias hit (25),
 * a tag hit (15) or an essence hit plus a substring (15) pass; a single essence
 * word does not.
 */
export const MIN_RELEVANCE = 15

interface Searchable {
  trigger: string
  essence: string
  label?: string | null
  cause?: string | null
  tags?: readonly string[]
  aliases?: readonly string[]
  moral_weight: number
}

/** Word overlap of a record with a query, without weight or layer boost. */
function relevanceScore(record: Searchable, queryStems: readonly string[], plainQuery: string, label?: string): number {
  const triggerHits = countHits(queryStems, contentStems(record.trigger))
  const aliasHits = countHits(queryStems, contentStems((record.aliases ?? []).join(' ')))
  const tagHits = countHits(queryStems, contentStems((record.tags ?? []).join(' ')))
  const essenceHits = countHits(queryStems, contentStems(record.essence))
  // A decision is often looked up by its reason, not its wording.
  const causeHits = countHits(queryStems, contentStems(record.cause ?? ''))
  // Raw substring is a fallback for identifiers and for stems our suffix list
  // misses; it needs a real word so "пере" does not match "пересобран".
  const substring = plainQuery.length >= 5
    && (normalize(record.trigger).includes(plainQuery)
      || normalize(record.essence).includes(plainQuery)
      || normalize(record.cause ?? '').includes(plainQuery)
      || normalize((record.tags ?? []).join(' ')).includes(plainQuery)
      || normalize((record.aliases ?? []).join(' ')).includes(plainQuery))
  if (triggerHits + aliasHits + tagHits + essenceHits + causeHits === 0 && !substring
    && !(label !== undefined && label.length > 0 && record.label === label)) return 0
  const queryKey = recordKey(plainQuery)
  const sameTrigger = queryKey.length > 0 && recordKey(record.trigger) === queryKey
  // Метка — тема, а не доказательство: она поднимает запись в ранжировании и
  // пропускает через порог, но вердикт её не считает (см. verdict.ts); вход по теме — by_label.
  const labelHit = label !== undefined && label.length > 0 && record.label === label
  // A cause is a first-class way to look a decision up, so it weighs like a tag.
  return triggerHits * 20 + aliasHits * 25 + tagHits * 15 + essenceHits * 10 + causeHits * 15
    + (substring ? 5 : 0) + (sameTrigger ? 100 : 0) + (labelHit ? 100 : 0)
}

/** Rank records by word overlap across trigger, tags, essence and cause; the record's weight (0–9) is added to the score and also drives eviction. */
export function search(records: readonly MemoryRecord[], query: string, limit: number, includeSuperseded = false, label?: string): MemoryRecord[] {
  const queryStems = contentStems(query)
  const plainQuery = normalize(query).trim()
  if (queryStems.length === 0 || plainQuery.length === 0) return []
  const scored: Array<{ record: MemoryRecord; score: number }> = []
  for (const record of records) {
    if (record.superseded_by !== null && !includeSuperseded) continue
    if (record.stale_reason != null && !includeSuperseded) continue
    const relevance = relevanceScore(record, queryStems, plainQuery, label)
    if (relevance < MIN_RELEVANCE) continue
    scored.push({ record, score: relevance + record.moral_weight })
  }
  scored.sort((a, b) => b.score - a.score
    || b.record.moral_weight - a.record.moral_weight
    || (a.record.updated_at < b.record.updated_at ? 1 : -1))
  return scored.slice(0, limit).map((entry) => entry.record)
}


export interface Layers {
  core: readonly MemoryRecord[]
  verbatim: readonly VerbatimRecord[]
  long: readonly LongRecord[]
  cold: readonly ColdRecord[]
}

export interface SearchHit {
  layer: Layer
  id: number
  score: number
}

/**
 * One query over the whole hierarchy, ordered by `order` (default: nearest
 * first). Every hit carries its layer, so the caller can label the source.
 */
/**
 * Second pass when the strict one returned nothing: a single essence hit is
 * weak evidence, so it is never shown as an ordinary find — only as a fallback
 * that says "no exact match, here is what is close".
 */
export const LOOSE_RELEVANCE = 10

export function searchLayers(
  layers: Layers,
  query: string,
  limit: number,
  order: readonly Layer[] = SEARCH_ORDER_DEFAULT,
  includeSuperseded = false,
  label?: string,
  threshold = MIN_RELEVANCE,
): SearchHit[] {
  const queryStems = contentStems(query)
  const plainQuery = normalize(query).trim()
  if (queryStems.length === 0 || plainQuery.length === 0) return []
  const scored: SearchHit[] = []
  for (const layer of order) {
    for (const record of layers[layer]) {
      if ((record as { superseded_by?: number | null }).superseded_by != null && !includeSuperseded) continue
      if ((record as { stale_reason?: string | null }).stale_reason != null && !includeSuperseded) continue
      const relevance = relevanceScore(record as Searchable, queryStems, plainQuery, label)
      if (relevance < threshold) continue
      scored.push({ layer, id: record.id, score: relevance + record.moral_weight + LAYER_BOOST[layer] })
    }
  }
  scored.sort((a, b) => b.score - a.score || LAYER_PRIORITY[a.layer] - LAYER_PRIORITY[b.layer] || a.id - b.id)
  return scored.slice(0, limit)
}

/**
 * The same search over several formulations of one question. The model knows
 * the operator's wording better than any stemmer: it supplies paraphrases, the
 * store returns real records. Hits are merged by layer and id, keeping the best
 * score, so a record found by two formulations is not duplicated.
 */
export function searchLayersMany(
  layers: Layers,
  queries: readonly string[],
  limit: number,
  order: readonly Layer[] = SEARCH_ORDER_DEFAULT,
  includeSuperseded = false,
  label?: string,
  threshold = MIN_RELEVANCE,
): SearchHit[] {
  const best = new Map<string, SearchHit>()
  for (const query of queries) {
    for (const hit of searchLayers(layers, query, limit, order, includeSuperseded, label, threshold)) {
      const key = `${hit.layer}:${hit.id}`
      const current = best.get(key)
      if (current === undefined || hit.score > current.score) best.set(key, hit)
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score || LAYER_PRIORITY[a.layer] - LAYER_PRIORITY[b.layer] || a.id - b.id).slice(0, limit)
}

/**
 * Topic view: every record of one closed-vocabulary label, no query needed.
 * A label is a decided answer to "what is this about", so a listing by label is
 * a first-class lookup rather than a keyword search with a filter bolted on.
 */
export function searchByLabel(
  layers: Layers,
  label: string,
  limit: number,
  order: readonly Layer[] = SEARCH_ORDER_DEFAULT,
  includeSuperseded = false,
): SearchHit[] {
  const wanted = String(label ?? '').trim()
  if (wanted.length === 0) return []
  const scored: SearchHit[] = []
  for (const layer of order) {
    for (const record of layers[layer]) {
      if ((record as { superseded_by?: number | null }).superseded_by != null && !includeSuperseded) continue
      if ((record as { stale_reason?: string | null }).stale_reason != null && !includeSuperseded) continue
      if ((record.label ?? null) !== wanted) continue
      scored.push({ layer, id: record.id, score: record.moral_weight + LAYER_BOOST[layer] })
    }
  }
  scored.sort((a, b) => b.score - a.score || LAYER_PRIORITY[a.layer] - LAYER_PRIORITY[b.layer] || a.id - b.id)
  return scored.slice(0, limit)
}
