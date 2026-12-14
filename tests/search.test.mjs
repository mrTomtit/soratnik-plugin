// Проверки поиска: то, что ломалось молча.
// Запуск: node tests/search.test.mjs (из каталога сборки)
import assert from 'node:assert/strict';
import { compact, appendCold } from '../src/store.ts';
import {
  searchLayers,
  searchLayersMany,
  searchByLabel,
  SEARCH_ORDER_DEFAULT,
  LOOSE_RELEVANCE,
  MIN_RELEVANCE,
} from '../src/search-lexical.ts';

const now = '2026-12-12T00:00:00.000Z';

function coreRecord(id, trigger, essence, extra = {}) {
  return {
    id,
    trigger,
    essence,
    tags: [],
    aliases: [],
    mirrors: [],
    moral_weight: 6,
    kind: 'факт',
    label: null,
    cause: null,
    evidence: [],
    supersedes: [],
    superseded_by: null,
    stale_reason: null,
    confirm_id: null,
    source: 'operator',
    formulated_by: 'operator',
    session: null,
    pinned: false,
    said_at: now,
    created_at: now,
    updated_at: now,
    hits: 0,
    ...extra,
  };
}

const search = (layers, query, threshold) =>
  searchLayers(layers, query, 5, SEARCH_ORDER_DEFAULT, false, undefined, threshold);

// 1. Вытеснение не должно отнимать способы найти запись.
const tagged = coreRecord(1, 'Сторож целостности', 'Считает хэши файлов и сравнивает с базовой линией', {
  tags: ['проверка', 'хэш'],
  aliases: ['защита файлов'],
});
const long = [{ id: 1, ...compact(tagged, now) }];
const evicted = { core: [], verbatim: [], long, cold: [] };
assert.equal(search(evicted, 'защита файлов').length, 1, 'алиас должен находить запись в дальней памяти');
assert.equal(search(evicted, 'хэш проверка').length, 1, 'теги должны находить запись в дальней памяти');

// Тот же путь через cold.
const cold = appendCold([], [long[0]], now);
assert.equal(search({ core: [], verbatim: [], long: [], cold }, 'защита файлов').length, 0,
  'cold по умолчанию не ищется — это намеренно');
assert.equal(searchLayers({ core: [], verbatim: [], long: [], cold }, 'защита файлов', 5, ['cold']).length, 1,
  'по scope: cold алиас работает');

// 2. Одно попадание в суть — не находка, но и не «нет записи».
// Та же основа, но не подстрока: ровно случай «стем совпал, а слово другое».
const faint = coreRecord(2, 'Чужой заголовок', 'Отмена записей');
const oneLayer = { core: [faint], verbatim: [], long: [], cold: [] };
assert.equal(search(oneLayer, 'отменой').length, 0, `строгий порог ${MIN_RELEVANCE} не пропускает одно слово сути`);
assert.equal(search(oneLayer, 'отменой', LOOSE_RELEVANCE).length, 1, `мягкий порог ${LOOSE_RELEVANCE} показывает слабое совпадение`);

// 3. Объединение формулировок не дублирует запись.
const two = {
  core: [
    coreRecord(3, 'Карантин правила', 'Правило ждёт прогон, прежде чем действовать'),
    coreRecord(4, 'Сторож', 'Проверяет файлы'),
  ],
  verbatim: [],
  long: [],
  cold: [],
};
const merged = searchLayersMany(two, ['карантин правила', 'прогон прежде чем действовать'], 5);
assert.equal(merged.filter((hit) => hit.id === 3).length, 1, 'две формулировки одной записи дают один хит');

// 4. Тема по метке не требует запроса и не путается с совпадением слов.
const labeled = coreRecord(5, 'Разное про память', 'Текст', { label: 'разное' });
const labelLayers = { core: [labeled], verbatim: [], long: [], cold: [] };
assert.equal(searchByLabel(labelLayers, 'разное', 5).length, 1, 'метка находит запись без запроса');
assert.equal(searchByLabel(labelLayers, 'другое', 5).length, 0, 'чужая метка ничего не находит');

// 5. Ничья по баллу разрешается слоем, а не алфавитом: рабочая память выше холодной.
// Балл = совпадение + вес + надбавка слоя. Здесь он намеренно равный: у кратковременной
// 20 совпадения + 5 веса + 60 надбавки, у холодной 85 совпадения + 0 веса.
const tieQuery = 'сторож память метка архив';
const tieCore = coreRecord(6, 'Сторож', 'текст без совпадений', { moral_weight: 5 });
const tieCold = coreRecord(7, 'сторож память метка архив обзор', 'текст без совпадений', { moral_weight: 0 });
const tieLayers = { core: [tieCore], verbatim: [], long: [], cold: [tieCold] };
const tieHits = searchLayers(tieLayers, tieQuery, 5, ['core', 'cold']);
assert.equal(tieHits.length, 2, 'обе записи попали в выдачу');
assert.equal(tieHits[0].score, tieHits[1].score, 'баллы равны — проверяется именно ничья');
assert.equal(tieHits[0].layer, 'core', 'при равном балле выше ближний слой, а не алфавитный');

console.log('search.test: 9 проверок пройдено');
