// Схема файлов памяти (src/schema.ts): формат, номер версии, миграции по шагам,
// отказ вместо тихого приведения. Каждая проверка — одно обещание схемы.
import assert from 'node:assert/strict';
import {
  FILE_VERSION,
  FORMAT_ARCHIVE,
  FORMAT_CORE,
  FORMAT_LONG,
  MemoryFileError,
  archiveFile,
  coreFile,
  longFile,
  readArchiveFile,
  readCoreFile,
  readLongFile,
  upgradeFile,
} from '../src/schema.ts';
import { migrate } from '../src/store.ts';

const NOW = '2026-12-13T20:00:00.000Z';
// Пути — только имена файлов: сборка не знает чужих каталогов.
const CORE_PATH = 'memory-core.test.json';
const LONG_PATH = 'memory-longterm.test.json';
const ARCHIVE_PATH = 'memory-archive.test.json';

function fresh(overrides = {}) {
  const legacy = { id: 7, trigger: 'Проверка', essence: 'Схема файла', moral_weight: 4, ...overrides };
  return migrate([legacy], NOW).records[0];
}

function cold(overrides = {}) {
  return {
    id: 42,
    trigger: 'Холодная проба',
    essence: 'Проверка схемы архива',
    moral_weight: 1,
    kind: 'факт',
    label: null,
    cause: null,
    evidence: [],
    supersedes: [],
    superseded_by: null,
    stale_reason: null,
    confirm_id: null,
    source: 'test',
    tags: [],
    aliases: [],
    said_at: NOW,
    created_at: NOW,
    archived_at: NOW,
    frozen_at: NOW,
    ...overrides,
  };
}

function verbatim(overrides = {}) {
  return {
    id: 100001,
    trigger: 'Дословно',
    essence: 'Точные слова',
    tags: [],
    aliases: [],
    moral_weight: 5,
    label: null,
    source: 'operator',
    said_at: NOW,
    pinned_at: NOW,
    ...overrides,
  };
}

// 1. Запись после записи читается без изменений: схема не правит данные молча.
const record = fresh();
const coreRoundTrip = readCoreFile(coreFile([record]), CORE_PATH, NOW);
assert.deepEqual(coreRoundTrip.value, [record], 'core: запись и чтение без изменений');
assert.equal(coreRoundTrip.changed, false, 'core: версия текущая — перезаписи не нужно');

// 2. Что именно лежит в файле: формат и номер версии.
const coreDoc = coreFile([record]);
assert.equal(coreDoc.format, FORMAT_CORE, 'core: формат в файле');
assert.equal(coreDoc.version, FILE_VERSION, 'core: номер версии в файле');
assert.equal(readArchiveFile(archiveFile({ verbatim: [], cold: [], removed: [] }), ARCHIVE_PATH, NOW).changed,
  false, 'архив: версия текущая — перезаписи не нужно');

// 3. Файл до версий — версия 0, миграция, а не догадка читателя.
const migratedCore = readCoreFile([{ id: 3, trigger: 'Старая', essence: 'Запись', moral_weight: 5 }], CORE_PATH, NOW);
assert.equal(migratedCore.changed, true, 'core v0: после миграции файл стоит перезаписать');
assert.equal(migratedCore.value[0].kind, 'факт', 'core v0: вид записи достроен миграцией');
assert.equal(migratedCore.value[0].formulated_by, 'unknown', 'core v0: авторство по умолчанию — unknown');

// 4. Старый вес приводится миграцией, а не загрузчиком: 99 → 9.
assert.equal(readCoreFile([{ id: 4, trigger: 'Вес', essence: 'Старый', moral_weight: 99 }], CORE_PATH, NOW)
  .value[0].moral_weight, 9, 'core v0: вес приведён к 0–9');

// 5. Файл текущей версии — проверка, а не приведение: вес строкой — отказ.
assert.throws(() => readCoreFile(coreFile([{ ...record, moral_weight: '5' }]), CORE_PATH, NOW),
  (error) => error instanceof MemoryFileError && /moral_weight/.test(error.message),
  'core v1: вес строкой — отказ со ссылкой на поле');

// 6. Неизвестный вид — отказ, а не «факт по умолчанию».
assert.throws(() => readCoreFile(coreFile([{ ...record, kind: 'чепуха' }]), CORE_PATH, NOW),
  /не соответствует схеме/,
  'core v1: чужой вид — отказ');

// 7. Лишнее поле — отказ: молча выбросить его значит потерять записанное.
assert.throws(() => readCoreFile(coreFile([{ ...record, attitude: 'уважение' }]), CORE_PATH, NOW),
  /не соответствует схеме/,
  'core v1: лишнее поле — отказ, а не тихое удаление');

// 8. Файл новее сборки — отказ, а не тихая перезапись.
assert.throws(() => readCoreFile({ format: FORMAT_CORE, version: 99, records: [] }, CORE_PATH, NOW),
  (error) => error instanceof MemoryFileError && /понимает до/.test(error.message),
  'core: версия новее сборки — отказ');

// 9. Формат чужого файла: длинную память не прочитать как рабочую.
assert.throws(() => readCoreFile({ format: FORMAT_LONG, version: FILE_VERSION, records: [] }, CORE_PATH, NOW),
  /формат файла/,
  'core: файл другого формата — отказ');

// 10. Дальняя память до версий: номера достраиваются по порядку.
const longRead = readLongFile([{ trigger: 'Дальняя' }, { trigger: 'Ещё' }], LONG_PATH, NOW);
assert.deepEqual(longRead.value.map((item) => item.id), [1, 2], 'long v0: номера достроены');
assert.equal(longRead.changed, true, 'long v0: файл стоит перезаписать');
assert.equal(readLongFile(longFile(longRead.value), LONG_PATH, NOW).changed, false, 'long v1: перезаписи не нужно');

// 11. Архив до версий: объект с тремя сегментами.
const legacyArchive = readArchiveFile({
  verbatim: [{ id: 100002, trigger: 'Дословно', essence: 'Слова', pinned_at: NOW }],
  cold: [cold()],
  removed: [],
}, ARCHIVE_PATH, NOW);
assert.equal(legacyArchive.changed, true, 'архив v0: файл стоит перезаписать');
assert.equal(legacyArchive.value.verbatim[0].source, 'legacy', 'архив v0: авторство дословной достроено');
assert.equal(legacyArchive.value.cold.length, 1, 'архив v0: холодные не потеряны');

// 12. Архив до версий: голый массив — только холодные.
const legacyCold = readArchiveFile([cold()], ARCHIVE_PATH, NOW);
assert.equal(legacyCold.value.verbatim.length, 0, 'архив v0 (массив): дословных нет');
assert.equal(legacyCold.value.cold.length, 1, 'архив v0 (массив): холодная сохранена');

// 13. Архив текущей версии: три сегмента читаются как есть.
const archiveRoundTrip = readArchiveFile(
  archiveFile({ verbatim: [verbatim()], cold: [cold()], removed: [] }),
  ARCHIVE_PATH,
  NOW,
);
assert.deepEqual(archiveRoundTrip.value.verbatim, [verbatim()], 'архив v1: дословная без изменений');
assert.deepEqual(archiveRoundTrip.value.cold, [cold()], 'архив v1: холодная без изменений');
assert.equal(archiveRoundTrip.changed, false, 'архив v1: перезаписи не нужно');

// 14. Шаг миграции поднимает номер версии: версия 0 → текущая.
const upgraded = upgradeFile([{ id: 5, trigger: 'Шаг', essence: 'Миграция' }], FORMAT_CORE, CORE_PATH, NOW);
assert.equal(upgraded.changed, true, 'upgradeFile: старый файл помечен как изменённый');
assert.equal(upgraded.body.version, FILE_VERSION, 'upgradeFile: тело получило текущую версию');

// 15. Холодная до версий писалась без tags/aliases: миграция достраивает, а не отказ.
const oldCold = readArchiveFile(
  { cold: [{ id: 9, trigger: 'Старая', essence: 'Холодная', moral_weight: 2 }] },
  ARCHIVE_PATH,
  NOW,
);
assert.deepEqual(oldCold.value.cold[0].tags, [], 'архив v0: недостающие tags достроены');
assert.deepEqual(oldCold.value.cold[0].aliases, [], 'архив v0: недостающие aliases достроены');

// 16. Порча формы — отказ до чтения, и текст называет файл.
assert.throws(() => readCoreFile('строка', CORE_PATH, NOW),
  (error) => error instanceof MemoryFileError && error.message.includes(CORE_PATH),
  'core: не файл — отказ с путём');

console.log('schema.test: 16 проверок пройдено');
