// Слой инструментов: то, что видит модель. Отдельно от чистых тестов поиска и зеркала:
// здесь проверяется проводка — отказы, закрепление, дубли в дальней, вердикт, форматы,
// замок, защита файла и сборка секций промпта.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const examples = path.join(here, '..', 'examples');
// Только свои файлы: сборка не должна знать чужих путей. Свой закон — через SORATNIK_LAW.
const law = [path.join(examples, 'constitution.md'), process.env.SORATNIK_LAW ?? '']
  .filter((file) => file.length > 0)
  .find((file) => fs.existsSync(file));
const labels = [path.join(examples, 'labels.json')].find((file) => fs.existsSync(file));
if (law === undefined || labels === undefined) throw new Error('нет constitution.md или labels.json: положи их в examples/ или задай SORATNIK_LAW');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'soratnik-tools-'));
fs.copyFileSync(law, path.join(data, 'constitution.md'));
fs.copyFileSync(labels, path.join(data, 'labels.json'));
fs.writeFileSync(path.join(data, 'persona.md'), '- Правило испытания\n');

const longSeed = [{
  id: 900, trigger: 'Дальняя тема', essence: 'дальний текст', moral_weight: 5, kind: 'факт', label: null,
  cause: null, evidence: [], supersedes: [], superseded_by: null, stale_reason: null, confirm_id: null,
  source: 'operator', said_at: '2026-12-01', created_at: '2026-12-01', archived_at: '2026-12-01',
  tags: [], aliases: [], mirrors: [],
}];
const coldSeed = [{
  id: 950, trigger: 'Холодная находка', essence: 'запись из архива', moral_weight: 5, kind: 'факт', label: null,
  cause: null, evidence: [], supersedes: [], superseded_by: null, stale_reason: null, confirm_id: null,
  source: 'operator', said_at: '2026-12-01', created_at: '2026-12-01', archived_at: '2026-12-01',
  frozen_at: '2026-12-02', tags: [], aliases: [], mirrors: [], note: 'тестовая проба',
}];
fs.writeFileSync(path.join(data, 'memory-longterm.json'), JSON.stringify(longSeed, null, 4));
fs.writeFileSync(path.join(data, 'memory-archive.json'), JSON.stringify({ verbatim: [], cold: coldSeed, removed: [] }, null, 4));

const { apply } = await import('../src/index.ts');
const { FILE_VERSION, FORMAT_CORE } = await import('../src/schema.ts');
const tools = new Map();
const handlers = new Map();
apply(
  { tools: { register: (definition) => tools.set(definition.name, definition) }, on: (event, handler) => handlers.set(event, handler) },
  {
    memoryPath: path.join(data, 'memory-core.json'),
    longTermPath: path.join(data, 'memory-longterm.json'),
    archivePath: path.join(data, 'memory-archive.json'),
    personaPath: path.join(data, 'persona.md'),
    constitutionPath: path.join(data, 'constitution.md'),
    labelsPath: path.join(data, 'labels.json'),
    journalPath: path.join(data, 'clarifications.log'),
    maxAnchors: 5, maxRecords: 400, maxLongRecords: 1500, mirrorConfirmations: 1,
  },
);

const call = async (name, args = {}) => String(await tools.get(name).execute(args));
const first = (text) => String(text).split('\n')[0];
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(data, name), 'utf-8'));
// Файлы памяти несут формат и номер версии; тесты смотрят на записи, не на обёртку.
const unwrapRecords = (doc) => (Array.isArray(doc) ? doc : Array.isArray(doc?.records) ? doc.records : []);
const unwrapArchive = (doc) => (Array.isArray(doc)
  ? { verbatim: [], cold: doc, removed: [] }
  : { verbatim: doc?.verbatim ?? [], cold: doc?.cold ?? [], removed: doc?.removed ?? [] });
const core = () => { try { return unwrapRecords(readJson('memory-core.json')); } catch { return []; } };
const long = () => unwrapRecords(readJson('memory-longterm.json'));
const archive = () => unwrapArchive(readJson('memory-archive.json'));
const find = (list, trigger) => list.find((record) => record.trigger === trigger);

let passed = 0;
const check = async (name, fn) => { await fn(); passed += 1; console.log('OK   ' + name); };

await check('факт записан', async () => {
  const text = await call('memory_add', { trigger: 'Первый факт', essence: 'Текст один', moral_weight: 5 });
  assert.match(text, /добавлена/);
  assert.equal(core().length, 1);
  assert.equal(core()[0].trigger, 'Первый факт');
});

await check('файл памяти несёт формат и номер версии', async () => {
  const doc = readJson('memory-core.json');
  assert.equal(doc.format, FORMAT_CORE, 'формат файла в самом файле');
  assert.equal(doc.version, FILE_VERSION, 'номер версии в самом файле');
  assert.ok(Array.isArray(doc.records), 'записи в поле records');
});

await check('метка вне словаря — отказ', async () => {
  const before = core().length;
  const text = await call('memory_add', { trigger: 'Метка чужая', essence: 'текст', moral_weight: 5, label: 'нет такой метки' });
  assert.match(text, /нет в словаре/);
  assert.equal(core().length, before);
});

await check('решение без причины — отказ', async () => {
  const text = await call('memory_add', { trigger: 'Решение без причины', essence: 'причина не названа', moral_weight: 5, kind: 'решение' });
  assert.match(text, /решение без причины/);
});

await check('вывод без основания — отказ', async () => {
  const text = await call('memory_add', { trigger: 'Пустой вывод', essence: 'основание не указано', moral_weight: 5, kind: 'вывод' });
  assert.match(text, /нет годного основания/);
});

await check('вывод с основанием принят', async () => {
  const fact = find(core(), 'Первый факт');
  const text = await call('memory_add', { trigger: 'Итог погоды', essence: 'погода вчера', moral_weight: 5, kind: 'вывод', evidence: [fact.id] });
  assert.match(text, /добавлена/);
  assert.ok(find(core(), 'Итог погоды'));
});

await check('тот же trigger — обновление, не дубль', async () => {
  const before = core().length;
  const text = await call('memory_add', { trigger: 'Первый факт', essence: 'Текст два', moral_weight: 6 });
  assert.match(text, /обновлена/);
  assert.equal(core().length, before);
});

await check('похожее с другим словом — отказ', async () => {
  const ok = await call('memory_add', { trigger: 'Сторож целостности', essence: 'считает хэши файлов', moral_weight: 5 });
  assert.match(ok, /добавлена/);
  const text = await call('memory_add', { trigger: 'Сторож целостности файлов', essence: 'считает хэши', moral_weight: 5 });
  assert.match(text, /похожее/);
});

await check('дубль в дальней памяти — отказ с адресом', async () => {
  const text = await call('memory_add', { trigger: 'Дальняя тема', essence: 'новый текст', moral_weight: 5 });
  assert.match(text, /long:900/);
});

await check('отмена записи в дальней — маркер, без удаления', async () => {
  const text = await call('memory_add', { trigger: 'Свежая дальняя тема', essence: 'замена вытесненной', moral_weight: 5, supersedes: [900] });
  assert.match(text, /добавлена/);
  assert.match(text, /long:900/);
  const fresh = find(core(), 'Свежая дальняя тема');
  const old = long().find((record) => record.id === 900);
  assert.equal(old.superseded_by, fresh.id);
  assert.ok(fresh.supersedes.includes(900));
  const usual = await call('memory_search', { query: 'Дальняя тема', scope: 'long' });
  assert.ok(!first(usual).includes('НАЙДЕНО'));
  assert.match(await call('memory_get', { id: 'long:900' }), /заменено #\d+/);
});

await check('отмена в холодной — отказ: архив', async () => {
  const text = await call('memory_add', { trigger: 'Отмена холода', essence: 'нельзя', moral_weight: 5, supersedes: [950] });
  assert.match(text, /архив/);
});

await check('pinned уходит в verbatim и покидает core', async () => {
  const text = await call('memory_add', { trigger: 'Дословная истина', essence: 'точный текст', moral_weight: 5, pinned: true });
  assert.match(text, /Дословный текст записан/);
  assert.ok(archive().verbatim.some((record) => record.trigger === 'Дословная истина'));
  assert.ok(!core().some((record) => record.trigger === 'Дословная истина'));
});

await check('повтор pinned — обновление того же verbatim', async () => {
  const text = await call('memory_add', { trigger: 'Дословная истина', essence: 'точный текст 2', moral_weight: 5, pinned: true });
  assert.match(text, /обновлён/);
  assert.equal(archive().verbatim.filter((record) => record.trigger === 'Дословная истина').length, 1);
});

await check('обычная запись при verbatim — отказ', async () => {
  const text = await call('memory_add', { trigger: 'Дословная истина', essence: 'другое', moral_weight: 5 });
  assert.match(text, /Уже хранится дословно/);
});

await check('confirm уточняет и не трогает дату сказанного', async () => {
  const fact = find(core(), 'Первый факт');
  const said = fact.said_at;
  const text = await call('memory_add', { trigger: 'Первый факт', essence: 'уточнённый текст', moral_weight: 6, relation: 'confirm', confirm_id: fact.id });
  assert.match(text, /уточнена/);
  const after = core().find((record) => record.id === fact.id);
  assert.equal(after.essence, 'уточнённый текст');
  assert.equal(after.said_at, said);
});

await check('supersedes закрывает старую запись', async () => {
  await call('memory_add', { trigger: 'Старое решение', essence: 'старое', moral_weight: 5 });
  const old = find(core(), 'Старое решение');
  const text = await call('memory_add', { trigger: 'Новый порядок', essence: 'новое', moral_weight: 5, supersedes: [old.id] });
  assert.match(text, /добавлена/);
  assert.equal(core().find((record) => record.id === old.id).superseded_by, find(core(), 'Новый порядок').id);
});

await check('вывод умирает с основанием: поиск не выдаёт, get показывает', async () => {
  const basis = find(core(), 'Первый факт');
  const text = await call('memory_add', { trigger: 'Переезд в другой город', essence: 'путь на восток', moral_weight: 5, kind: 'вывод', evidence: [basis.id] });
  assert.match(text, /добавлена/);
  await call('memory_add', { trigger: 'Новый факт', essence: 'замена', moral_weight: 5, supersedes: [basis.id] });
  const inference = find(core(), 'Переезд в другой город');
  assert.match(inference.stale_reason ?? '', /отменено/);
  const found = await call('memory_search', { query: 'Переезд в другой город' });
  assert.ok(!found.includes('#' + inference.id));
  const full = await call('memory_get', { id: String(inference.id) });
  assert.match(full, /Устарело/);
});

await check('вердикт НАЙДЕНО по заголовку', async () => {
  const text = await call('memory_search', { query: 'Сторож целостности' });
  assert.match(first(text), /НАЙДЕНО/);
});

await check('вердикт УТОЧНИТЬ по совпадению в сути', async () => {
  await call('memory_add', { trigger: 'Совсем другой заголовок', essence: 'редкоеслово', moral_weight: 5 });
  const text = await call('memory_search', { query: 'редкоеслово' });
  assert.match(first(text), /УТОЧНИТЬ/);
});

await check('вердикт ПУСТО с числом и пометкой о холоде', async () => {
  const text = await call('memory_search', { query: 'квантовый пингвин' });
  assert.match(first(text), /ПУСТО/);
  assert.match(text, /просмотрено \d+ записей/);
  assert.match(text, /Холодный слой не искался/);
});

await check('by_label находит и отказывает на чужой метке', async () => {
  await call('memory_add', { trigger: 'Помеченная запись', essence: 'пометка темы', moral_weight: 5, label: 'разное' });
  const found = await call('memory_search', { by_label: true, label: 'разное' });
  assert.match(found, /Записи по метке «разное»/);
  assert.match(found, /Помеченная запись/);
  const bad = await call('memory_search', { by_label: true, label: 'нет-такой' });
  assert.match(bad, /нет в словаре/);
});

await check('scope cold: только по явному запросу', async () => {
  const usual = await call('memory_search', { query: 'Холодная находка' });
  assert.ok(!first(usual).includes('НАЙДЕНО'));
  const explicit = await call('memory_search', { query: 'Холодная находка', scope: 'cold' });
  assert.match(first(explicit), /НАЙДЕНО/);
});

await check('memory_get: форматы слоёв', async () => {
  const record = find(core(), 'Сторож целостности');
  assert.match(first(await call('memory_get', { id: String(record.id) })), new RegExp('^#' + record.id + ' '));
  assert.match(first(await call('memory_get', { id: 'long:900' })), /^long:900/);
  const coldView = await call('memory_get', { id: 'cold:950' });
  assert.match(first(coldView), /^cold:950/);
  assert.match(first(coldView), /Пометка: тестовая проба/);
  const firstVerbatim = archive().verbatim[0];
  assert.ok(firstVerbatim, 'дословные есть');
  assert.match(first(await call('memory_get', { id: `verbatim:${firstVerbatim.id}` })), new RegExp('^verbatim:' + firstVerbatim.id));
});

await check('memory_label меняет только метку', async () => {
  const record = find(core(), 'Сторож целостности');
  const before = { said: record.said_at, updated: record.updated_at, hits: record.hits };
  const text = await call('memory_label', { id: record.id, label: 'разное' });
  assert.match(text, /Метка записи/);
  const after = core().find((item) => item.id === record.id);
  assert.equal(after.label, 'разное');
  assert.equal(after.said_at, before.said);
  assert.equal(after.updated_at, before.updated);
  assert.equal(after.hits, before.hits);
});

await check('memory_remove: только verbatim, причина и след', async () => {
  const target = archive().verbatim[0];
  assert.ok(target, 'есть дословная для удаления');
  const short = await call('memory_remove', { id: `verbatim:${target.id}`, reason: 'коротко' });
  assert.match(short, /Не удалено/);
  const done = await call('memory_remove', { id: `verbatim:${target.id}`, reason: 'оператор просил убрать дословную' });
  assert.match(done, /удалена/);
  assert.ok(archive().removed.some((record) => record.id === target.id && record.reason.includes('оператор')));
});

await check('новый id выше дальней и холодной', async () => {
  await call('memory_add', { trigger: 'Бархатный сезон', essence: 'осенний воздух', moral_weight: 5 });
  assert.ok(find(core(), 'Бархатный сезон').id > 950);
});

await check('устаревший замок снимается, запись проходит', async () => {
  const lockPath = path.join(data, 'memory-core.json.lock');
  fs.writeFileSync(lockPath, '999999');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  const text = await call('memory_add', { trigger: 'Проверка замка', essence: 'время под замком', moral_weight: 5 });
  assert.match(text, /добавлена/);
  assert.ok(!fs.existsSync(lockPath));
});

await check('битый JSON — отказ, файл не тронут', async () => {
  const corePath = path.join(data, 'memory-core.json');
  const saved = fs.readFileSync(corePath, 'utf-8');
  fs.writeFileSync(corePath, '{"broken":');
  const text = await call('memory_search', { query: 'что-нибудь' });
  assert.match(first(text), /Память не читается/);
  assert.equal(fs.readFileSync(corePath, 'utf-8'), '{"broken":');
  fs.writeFileSync(corePath, saved);
});

await check('чтение не пишет: поиск не сохраняет переселение', async () => {
  const corePath = path.join(data, 'memory-core.json');
  const saved = fs.readFileSync(corePath, 'utf-8');
  // Старый файл (без обёртки) — версия 0: чтение обязано мигрировать в памяти,
  // но не писать файл.
  const legacy = unwrapRecords(JSON.parse(saved)).map((record) => {
    const copy = { ...record };
    delete copy.pinned;
    delete copy.mirrors;
    delete copy.formulated_by;
    delete copy.stale_reason;
    return copy;
  });
  fs.writeFileSync(corePath, JSON.stringify(legacy, null, 4));
  const before = fs.readFileSync(corePath, 'utf-8');
  const text = await call('memory_search', { query: 'флюгегехаймен квазиморфный' });
  assert.match(first(text), /ПУСТО/);
  assert.equal(fs.readFileSync(corePath, 'utf-8'), before, 'чтение не имеет права переписывать файл');
  const full = await call('memory_get', { id: String(legacy[0].id) });
  assert.match(full, /Формулировка/);
  fs.writeFileSync(corePath, saved);
});

await check('каталог вместо файла — отказ, а не запись поверх', async () => {
  const corePath = path.join(data, 'memory-core.json');
  const saved = fs.readFileSync(corePath, 'utf-8');
  fs.rmSync(corePath);
  fs.mkdirSync(corePath);
  try {
    const text = await call('memory_add', { trigger: 'Запись поверх сбоя', essence: 'не должна лечь', moral_weight: 5 });
    assert.match(first(text), /Память не читается/);
    assert.ok(fs.statSync(corePath).isDirectory(), 'путь не должен быть перезаписан записью');
  } finally {
    fs.rmSync(corePath, { recursive: true, force: true });
    fs.writeFileSync(corePath, saved);
  }
});

await check('вытеснение: сбой записи в дальнюю не теряет записи', async () => {
  const corePath = path.join(data, 'memory-core.json');
  const longPath = path.join(data, 'memory-longterm.json');
  const savedCore = fs.readFileSync(corePath, 'utf-8');
  const savedLong = fs.readFileSync(longPath, 'utf-8');
  const template = unwrapRecords(JSON.parse(savedCore))[0];
  const many = Array.from({ length: 402 }, (_, index) => ({
    ...JSON.parse(JSON.stringify(template)),
    id: 2000 + index,
    trigger: `Вытеснение проба ${index}`,
    essence: `проба вытеснения ${index}`,
    label: null,
    superseded_by: null,
    stale_reason: null,
    pinned: false,
    hits: 0,
    evidence: [],
    supersedes: [],
  }));
  // Файл текущей версии: проверяется сбой вытеснения, а не миграция формата.
  fs.writeFileSync(corePath, JSON.stringify({ format: FORMAT_CORE, version: FILE_VERSION, records: many }, null, 4));
  const before = fs.readFileSync(corePath, 'utf-8');
  fs.chmodSync(longPath, 0o444);
  try {
    await assert.rejects(async () => call('memory_add', { trigger: 'Аметистовый грифон', essence: 'редкая птица', moral_weight: 9 }));
    assert.equal(fs.readFileSync(corePath, 'utf-8'), before, 'рабочая память не должна измениться');
    assert.equal(unwrapRecords(JSON.parse(fs.readFileSync(corePath, 'utf-8'))).length, 402);
  } finally {
    fs.chmodSync(longPath, 0o666);
    fs.writeFileSync(corePath, savedCore);
    fs.writeFileSync(longPath, savedLong);
  }
});

await check('запрос из одного слова — разбор по темам и уточнение', async () => {
  const text = await call('memory_search', { query: 'журнал' });
  assert.match(first(text), /УТОЧНИТЬ/);
  assert.match(text, /запрос из одного слова/);
  assert.match(text, /Переформулируй/);
});

await check('вердикт по смыслу: сильный свидетель и слабый закрывают', async () => {
  const added = await call('memory_add', {
    trigger: 'Смысловой вердикт',
    essence: 'запись для проверки доказательства по полям, а не по словам',
    moral_weight: 5,
    kind: 'решение',
    cause: 'Алый бархат крепок и дёшев в работе',
    tags: ['алый', 'бархат'],
    label: 'аппарат и инструменты памяти',
    force: true,
  });
  assert.match(first(added), /добавлена/);
  const text = await call('memory_search', { query: 'аппарат инструменты памяти алый бархат' });
  assert.match(first(text), /НАЙДЕНО/);
  assert.match(first(text), /по смыслу/);
});

await check('два сильных свидетеля закрывают без слабых', async () => {
  const added = await call('memory_add', {
    trigger: 'Пара сильных свидетелей',
    essence: 'запись для проверки двух сильных признаков',
    moral_weight: 5,
    label: 'стек и запуск копии',
    aliases: ['ежевичный'],
    force: true,
  });
  assert.match(first(added), /добавлена/);
  const text = await call('memory_search', { query: 'стек запуск ежевичный' });
  assert.match(first(text), /НАЙДЕНО/);
  assert.match(first(text), /по смыслу/);
});

await check('метка «разное» не годится в сильные свидетели', async () => {
  const added = await call('memory_add', {
    trigger: 'Свалка посторонних проб',
    essence: 'запись с меткой разное и двумя тегами',
    moral_weight: 5,
    tags: ['сапфир', 'янтарь'],
    label: 'разное',
    force: true,
  });
  assert.match(first(added), /добавлена/);
  const text = await call('memory_search', { query: 'разное сапфир янтарь' });
  assert.ok(!first(text).includes('НАЙДЕНО'), 'метка «разное» и два тега — два слабых, не доказательство');
});

await check('два слабых признака не закрывают вопрос', async () => {
  const text = await call('memory_search', { query: 'алый бархат крепок дёшев' });
  assert.ok(!first(text).includes('НАЙДЕНО'), 'теги и причина без метки и алиаса — не доказательство');
});

await check('правка без вида не сбрасывает вид и причину решения', async () => {
  const added = await call('memory_add', {
    trigger: 'Решение для проверки правки',
    essence: 'решение с причиной',
    moral_weight: 5,
    kind: 'решение',
    cause: 'потому что иначе теряется смысл',
    label: 'разное',
    force: true,
  });
  assert.match(first(added), /добавлена/);
  const id = find(core(), 'Решение для проверки правки').id;
  const updated = await call('memory_add', {
    trigger: 'Решение для проверки правки',
    essence: 'решение с причиной, формулировка уточнена',
    force: true,
  });
  assert.match(first(updated), /обновлена/);
  const record = find(core(), 'Решение для проверки правки');
  assert.equal(record.id, id, 'та же запись');
  assert.equal(record.kind, 'решение', 'вид сохранён');
  assert.equal(record.cause, 'потому что иначе теряется смысл', 'причина сохранена');
});

await check('правка вывода без основания сохраняет основание', async () => {
  await call('memory_add', { trigger: 'Основание для правки', essence: 'факт-основание', moral_weight: 5, label: 'разное', force: true });
  const basis = find(core(), 'Основание для правки').id;
  await call('memory_add', {
    trigger: 'Вывод для правки',
    essence: 'вывод из факта',
    moral_weight: 5,
    kind: 'вывод',
    evidence: [basis],
    force: true,
  });
  const before = find(core(), 'Вывод для правки');
  assert.deepEqual(before.evidence, [basis]);
  await call('memory_add', { trigger: 'Вывод для правки', essence: 'вывод, текст уточнён', force: true });
  const after = find(core(), 'Вывод для правки');
  assert.equal(after.kind, 'вывод', 'вид сохранён');
  assert.deepEqual(after.evidence, [basis], 'основание сохранено');
});

await check('вес вне 0–9 — отказ, вес не меняется', async () => {
  const record = find(core(), 'Решение для проверки правки');
  const before = record.moral_weight;
  const big = await call('memory_add', { relation: 'confirm', confirm_id: record.id, essence: 'попытка веса 99', moral_weight: 99 });
  assert.match(first(big), /Не записано/);
  const junk = await call('memory_add', { relation: 'confirm', confirm_id: record.id, essence: 'попытка веса «много»', moral_weight: 'много' });
  assert.match(first(junk), /Не записано/);
  assert.equal(find(core(), 'Решение для проверки правки').moral_weight, before, 'вес не тронут');
});

await check('дословная получает номер из своего блока', async () => {
  const added = await call('memory_add', {
    trigger: 'Блочная нумерация дословной',
    essence: 'проверка отдельного блока номеров',
    moral_weight: 5,
    pinned: true,
    force: true,
  });
  assert.match(first(added), /verbatim/);
  const record = archive().verbatim.find((item) => item.trigger === 'Блочная нумерация дословной');
  assert.ok(record, 'запись в дословных');
  assert.ok(record.id >= 100001, `номер из блока, получено ${record.id}`);
});

await check('pinned сообщает, что тема осталась в нижнем слое', async () => {
  const text = await call('memory_add', {
    trigger: 'Дальняя тема',
    essence: 'дословный текст той же темы',
    moral_weight: 5,
    pinned: true,
    force: true,
  });
  assert.match(first(text), /Дословный текст/);
  assert.match(text, /Та же тема осталась в нижних слоях: long:900/);
  assert.match(text, /не удаляется/);
  assert.ok(archive().verbatim.some((record) => record.trigger === 'Дальняя тема'), 'дословная записана');
  assert.ok(long().some((record) => record.id === 900), 'старая копия в дальней не тронута');
});

await check('кандидаты УТОЧНИТЬ помечены силой близости', async () => {
  await call('memory_add', {
    trigger: 'Три слоя памяти хранят след',
    essence: 'память хранит слои и вытеснение',
    moral_weight: 5,
    label: 'разное',
    force: true,
  });
  const text = await call('memory_search', { query: 'вытеснение памятью' });
  assert.match(first(text), /УТОЧНИТЬ/);
  assert.match(text, /близость: (сильная|средняя|слабая)/);
  assert.match(text, /ключ \d/);
});

await check('неизвестный scope — отказ, а не падение', async () => {
  const text = await call('memory_search', { query: 'сторож целостности', scope: 'memory' });
  assert.match(text, /scope «memory» неизвестен/);
  assert.match(text, /Допустимо: all, local, verbatim, long, cold/);
});

await check('поиск по метке оставляет событие в журнале', async () => {
  await call('memory_search', { by_label: true, label: 'разное' });
  const lines = fs.readFileSync(path.join(data, 'clarifications.log'), 'utf-8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.event, 'by_label');
  assert.equal(last.label, 'разное');
  assert.ok(typeof last.found === 'number');
  assert.match(String(last.note), /не доказательство/);
});

await check('сбой журнала не мешает поиску', async () => {
  const journalPath = path.join(data, 'clarifications.log');
  const saved = fs.readFileSync(journalPath, 'utf-8');
  fs.rmSync(journalPath);
  fs.mkdirSync(journalPath);
  try {
    const text = await call('memory_search', { by_label: true, label: 'разное' });
    assert.match(text, /Записи по метке|записей нет/);
  } finally {
    fs.rmSync(journalPath, { recursive: true, force: true });
    fs.writeFileSync(journalPath, saved);
    const fallback = `${journalPath}.error`;
    if (fs.existsSync(fallback)) fs.rmSync(fallback);
  }
});

await check('отказ памяти пишется в журнал с причиной', async () => {
  const before = fs.readFileSync(path.join(data, 'clarifications.log'), 'utf-8').trim().split('\n').length;
  const text = await call('memory_add', {
    trigger: 'Решение без причины',
    essence: 'отказ по причине',
    moral_weight: 5,
    kind: 'решение',
    force: true,
  });
  assert.match(first(text), /Не записано/);
  const lines = fs.readFileSync(path.join(data, 'clarifications.log'), 'utf-8').trim().split('\n');
  assert.equal(lines.length, before + 1, 'ровно одно событие');
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.event, 'refused');
  assert.equal(last.reason, 'cause');
  assert.equal(last.trigger, 'Решение без причины');
});

await check('уточнение пишется в журнал', async () => {
  const record = find(core(), 'Решение для проверки правки');
  assert.ok(record, 'есть запись для уточнения');
  const text = await call('memory_add', { relation: 'confirm', confirm_id: record.id, essence: 'уточнённая формулировка' });
  assert.match(first(text), /уточнена/);
  const lines = fs.readFileSync(path.join(data, 'clarifications.log'), 'utf-8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.event, 'confirm');
  assert.equal(last.id, record.id);
  assert.deepEqual(last.fields, ['essence']);
});

await check('сборка промпта дважды — без дублей секций', async () => {
  const assemble = handlers.get('system-prompt/assemble');
  const assembly = { sections: [] };
  await assemble(assembly, { session: { id: 's1' } });
  await assemble(assembly, { session: { id: 's1' } });
  const names = assembly.sections.map((section) => section.name);
  assert.equal(names.filter((name) => name === 'constitution').length, 1);
  assert.equal(names.filter((name) => name === 'local-memory:instruction').length, 1);
  assert.equal(names.filter((name) => name === 'persona:rules').length, 1);
});

// Блок 100000 — запас для дословных. Пока их номера входили в общий порог,
// каждая новая рабочая запись получала номер из этого блока.
await check('блок 100000 остаётся за дословными', async () => {
  const workerTop = core().reduce((highest, record) => Math.max(highest, record.id), 0);
  await call('memory_add', { trigger: 'Дословная проба блока', essence: 'точный текст пробы', moral_weight: 5, pinned: true });
  const pinned = find(archive().verbatim, 'Дословная проба блока');
  assert.ok(pinned, 'дословная записана');
  assert.ok(pinned.id >= 100000, 'номер дословной из блока 100000');
  await call('memory_add', { trigger: 'Работа после дословной пробы', essence: 'нумерация продолжается', moral_weight: 5, relation: 'new' });
  const worker = find(core(), 'Работа после дословной пробы');
  assert.ok(worker, 'рабочая запись добавлена');
  assert.equal(worker.id, workerTop + 1, 'номер рабочей записи идёт от рабочего максимума');
  assert.ok(worker.id < 100000, 'рабочая запись не попала в блок дословных');
  await call('memory_add', { trigger: 'Вторая дословная проба', essence: 'ещё точный текст', moral_weight: 5, pinned: true });
  const second = find(archive().verbatim, 'Вторая дословная проба');
  assert.ok(second, 'вторая дословная записана');
  assert.ok(second.id >= 100000, 'вторая дословная — из своего блока');
  assert.ok(core().every((record) => record.id !== second.id), 'номер дословной свободен от рабочей памяти');
});

// Сверка при загрузке обязана искать основание по всем слоям: вытесненное
// основание живо в дальней памяти, и вывод по нему не должен гаснуть.
await check('основание в дальней не убивает вывод при загрузке', async () => {
  const corePath = path.join(data, 'memory-core.json');
  const longPath = path.join(data, 'memory-longterm.json');
  const savedCore = fs.readFileSync(corePath, 'utf-8');
  const savedLong = fs.readFileSync(longPath, 'utf-8');
  const witness = {
    id: 905, trigger: 'Дальний свидетель', essence: 'основание в дальней', moral_weight: 5, kind: 'факт',
    label: null, cause: null, evidence: [], supersedes: [], superseded_by: null, stale_reason: null,
    confirm_id: null, source: 'operator', said_at: '2026-12-01', created_at: '2026-12-01',
    archived_at: '2026-12-01', tags: [], aliases: [],
  };
  fs.writeFileSync(longPath, JSON.stringify(unwrapRecords(readJson('memory-longterm.json')).concat([witness]), null, 4));
  const template = unwrapRecords(JSON.parse(savedCore))[0];
  const hypothesis = {
    ...template, id: 4242, trigger: 'Вывод по дальнему', essence: 'следствие', moral_weight: 5,
    kind: 'вывод', evidence: [905], superseded_by: null, stale_reason: null, confirm_id: null,
    pinned: false, hits: 0, label: null, cause: null, tags: [], aliases: [],
  };
  fs.writeFileSync(corePath, JSON.stringify({ format: FORMAT_CORE, version: FILE_VERSION, records: [hypothesis] }, null, 4));
  try {
    const text = await call('memory_get', { id: '4242' });
    assert.ok(!/Устарело: основание/.test(text), 'вывод не должен умирать при живом основании в дальней');
    const after = unwrapRecords(readJson('memory-core.json')).find((record) => record.id === 4242);
    assert.equal(after.stale_reason, null, 'ложная пометка не должна попадать в файл');
    const refined = await call('memory_add', {
      trigger: 'Вывод по дальнему', essence: 'уточнённый текст', relation: 'confirm', confirm_id: 4242,
    });
    assert.match(refined, /уточнена/, 'уточнение вывода с основанием в дальней проходит');
  } finally {
    fs.writeFileSync(corePath, savedCore);
    fs.writeFileSync(longPath, savedLong);
  }
});

// Перенос в дословные обязан сохранять номер записи: иначе evidence/supersedes
// указывают в пустоту, и выводы умирают на живом тексте.
await check('pinned сохраняет номер записи и не убивает вывод', async () => {
  await call('memory_add', { trigger: 'Тихая заводь', essence: 'тихий берег', moral_weight: 5, label: 'разное' });
  const basis = find(core(), 'Тихая заводь');
  const made = await call('memory_add', {
    trigger: 'Вечерний шелест', essence: 'вечерний свет', moral_weight: 5, kind: 'вывод', evidence: [basis.id], label: 'разное',
  });
  assert.match(made, /добавлена/);
  const pinnedText = await call('memory_add', {
    trigger: 'Тихая заводь', essence: 'тихий берег', moral_weight: 5, pinned: true,
  });
  assert.match(pinnedText, /номер записи сохранён/);
  const verbatim = find(archive().verbatim, 'Тихая заводь');
  assert.ok(verbatim, 'дословная записана');
  assert.equal(verbatim.id, basis.id, 'номер записи сохранён при переносе');
  const inference = find(core(), 'Вечерний шелест');
  assert.equal(inference.stale_reason, null, 'вывод не умер: основание с тем же номером в verbatim');
});

// Уточнение проходит те же инварианты, что и запись: иначе confirm обходил бы
// правила «решение — с причиной» и «вывод — с основанием».
await check('confirm не создаёт вывод без основания и решение без причины', async () => {
  await call('memory_add', { trigger: 'Седой гранит', essence: 'серый камень', moral_weight: 5, label: 'разное' });
  await call('memory_add', { trigger: 'Мшистый валун', essence: 'зелёный мох', moral_weight: 5, label: 'разное' });
  const target = find(core(), 'Седой гранит');
  const basis = find(core(), 'Мшистый валун');
  const asInference = await call('memory_add', {
    trigger: 'Седой гранит', essence: 'серый камень', relation: 'confirm', confirm_id: target.id, kind: 'вывод',
  });
  assert.match(asInference, /нет годного основания/);
  assert.equal(find(core(), 'Седой гранит').kind, 'факт', 'вид не изменён отказом');
  const asDecision = await call('memory_add', {
    trigger: 'Седой гранит', essence: 'серый камень', relation: 'confirm', confirm_id: target.id, kind: 'решение',
  });
  assert.match(asDecision, /решение без причины/);
  const selfBasis = await call('memory_add', {
    trigger: 'Седой гранит', essence: 'серый камень', relation: 'confirm', confirm_id: target.id, kind: 'вывод', evidence: [target.id],
  });
  assert.match(selfBasis, /нет годного основания/, 'запись не может быть основанием самой себе');
  const asInferenceOk = await call('memory_add', {
    trigger: 'Седой гранит', essence: 'серый камень', relation: 'confirm', confirm_id: target.id, kind: 'вывод', evidence: [basis.id],
  });
  assert.match(asInferenceOk, /уточнена/);
  const record = find(core(), 'Седой гранит');
  assert.equal(record.kind, 'вывод', 'вид изменён');
  assert.deepEqual(record.evidence, [basis.id], 'основание записано');
});

// «Когда сказано» — история записи, а не отметка правки: правка её не двигает.
await check('правка не переписывает дату сказанного', async () => {
  await call('memory_add', { trigger: 'Медный слиток', essence: 'прохладный металл', moral_weight: 5, label: 'разное' });
  const before = find(core(), 'Медный слиток');
  await new Promise((resolve) => setTimeout(resolve, 15));
  await call('memory_add', { trigger: 'Медный слиток', essence: 'прохладный металл, уточнён', moral_weight: 5 });
  const after = find(core(), 'Медный слиток');
  assert.equal(after.said_at, before.said_at, 'дата сказанного сохранена');
  assert.ok(after.updated_at !== before.updated_at, 'дата обновления сдвинулась');
});

// Основание живёт в дальней памяти после вытеснения — вывод по нему записать можно.
await check('вывод строится на основании из дальней памяти', async () => {
  const longPath = path.join(data, 'memory-longterm.json');
  const saved = fs.readFileSync(longPath, 'utf-8');
  const witness = {
    id: 906, trigger: 'Совиный крик', essence: 'ночная птица', moral_weight: 5, kind: 'факт',
    label: null, cause: null, evidence: [], supersedes: [], superseded_by: null, stale_reason: null,
    confirm_id: null, source: 'operator', said_at: '2026-12-01', created_at: '2026-12-01',
    archived_at: '2026-12-01', tags: [], aliases: [],
  };
  fs.writeFileSync(longPath, JSON.stringify(unwrapRecords(readJson('memory-longterm.json')).concat([witness]), null, 4));
  try {
    const text = await call('memory_add', {
      trigger: 'Лунный отблеск', essence: 'пруд под луной', moral_weight: 5, kind: 'вывод', evidence: [906], label: 'разное',
    });
    assert.match(text, /добавлена/);
    assert.deepEqual(find(core(), 'Лунный отблеск').evidence, [906], 'основание из дальней записано');
  } finally {
    fs.writeFileSync(longPath, saved);
  }
});

// Молчание об авторе не делает пересказ агента словами оператора.
await check('дословная без автора не приписывается оператору', async () => {
  await call('memory_add', { trigger: 'Вербальный след', essence: 'слова без автора', moral_weight: 5, pinned: true });
  assert.equal(find(archive().verbatim, 'Вербальный след').source, 'agent', 'без автора — пересказ агента');
  await call('memory_add', {
    trigger: 'Вербальный след', essence: 'слова без автора', moral_weight: 5, pinned: true, formulated_by: 'operator',
  });
  assert.equal(find(archive().verbatim, 'Вербальный след').source, 'operator', 'с явным автором — оператор');
});

fs.rmSync(data, { recursive: true, force: true });
console.log('tools.test: ' + passed + ' проверок пройдено');
