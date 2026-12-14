// Отсев и вердикт — механизм, а не метод: «нашлось» не зависит от того, как
// метод искал. Доказательством считается либо совпадение слов в заголовке,
// алиасе или теге, либо совпадение по смыслу — по полям, которые
// человек заполняет осознанно: метка, теги, причина, алиас. Совпадение в тексте
// сути остаётся похожестью слов: на замере оно давало ложные «нашлось».
import { contentStems, sameWord } from './store.ts'

/**
 * Свидетели различаются по силе. Сильные — метка и алиас: тема, названная
 * человеком. Слабые — два тега и причина: уточняют, но тему не задают.
 * Сборка закрытия: два сильных, либо один сильный и один слабый. Два слабых без
 * сильного не закрывают — иначе совпавшие теги решают за тему.
 *
 * «Разное» сильным свидетелем не считается: свалка — это отсутствие темы,
 * а не тема. Такая метка идёт в слабые.
 */
export const DUMP_LABEL = 'разное'

export function closesBySense(signs: readonly SemanticSign[], label?: string | null): boolean {
  const strong = signs.filter((sign) => sign === 'алиас' || (sign === 'метка' && label !== DUMP_LABEL)).length
  const weak = signs.length - strong
  return strong >= 2 || (strong >= 1 && weak >= 1)
}

/** Метка — тема, а не строка: достаточно половины её содержательных слов. */
export const LABEL_HIT = 0.5

export type SemanticSign = 'метка' | 'теги' | 'причина' | 'алиас'

function overlap(queryStems: readonly string[], own: readonly string[]): number {
  return queryStems.filter((stem) => own.some((candidate) => sameWord(stem, candidate))).length
}

/**
 * Смысловые признаки записи против набора формулировок запроса. Только поля,
 * которые пишет человек: текст сути сюда не входит и доказательством не считается.
 */
export function semanticEvidence(
  record: {
    label?: string | null
    tags?: readonly string[]
    kind?: string
    cause?: string | null
    aliases?: readonly string[]
  },
  queries: readonly string[],
): SemanticSign[] {
  const queryStems = [...new Set(queries.flatMap((query) => contentStems(query)))]
  if (queryStems.length === 0) return []
  const found: SemanticSign[] = []
  const labelStems = record.label ? contentStems(record.label) : []
  if (labelStems.length > 0
    && overlap(queryStems, labelStems) >= Math.max(1, Math.ceil(labelStems.length * LABEL_HIT))) {
    found.push('метка')
  }
  const hitTags = (record.tags ?? []).filter((tag) => overlap(queryStems, contentStems(tag)) > 0)
  if (hitTags.length >= 2) found.push('теги')
  if ((record.kind === 'решение' || record.kind === 'вывод')
    && overlap(queryStems, contentStems(record.cause ?? '')) >= 2) {
    found.push('причина')
  }
  const aliasCovered = (record.aliases ?? []).some((alias) => {
    const own = contentStems(alias)
    return own.length > 0 && own.every((stem) => queryStems.some((candidate) => sameWord(candidate, stem)))
  })
  if (aliasCovered) found.push('алиас')
  return found
}
/** Отсев: доля слов запроса, найденных в заголовке, алиасах и тегах записи. */
export const KEY_HIT = 0.75

/**
 * Key coverage is evidence of knowledge, not of wording: the title, aliases and
 * tags are written by a human. A match in the body text alone is not enough —
 * measured on the original memory it produced false "found" answers.
 */
export function keyCoverage(
  record: { trigger: string; aliases?: readonly string[]; tags?: readonly string[] },
  query: string,
): number {
  const queryStems = contentStems(query)
  if (queryStems.length === 0) return 0
  const own = contentStems([record.trigger, ...(record.aliases ?? []), ...(record.tags ?? [])].join(' '))
  if (own.length === 0) return 0
  const matched = queryStems.filter((stem) => own.some((candidate) => sameWord(stem, candidate))).length
  return matched / queryStems.length
}
