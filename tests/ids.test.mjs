// Правило нумерации — одно (src/ids.ts). Здесь его собственные проверки:
// уникальность по слоям, рабочий диапазон ниже блока дословных, дословные — от блока.
import assert from 'node:assert/strict';
import { VERBATIM_ID_BASE, nextWorkerId, nextVerbatimId } from '../src/ids.ts';

assert.equal(nextWorkerId([0, 350, 342, 341]), 351, 'номер сразу за максимумом рабочих слоёв');
assert.equal(nextWorkerId([]), 1, 'пустая память — первый рабочий номер');
assert.equal(nextWorkerId([1, 2, 1000]), 1001, 'дырки не заполняются, номер растёт');
assert.throws(() => nextWorkerId([VERBATIM_ID_BASE - 1]), /блок/i, 'на границе блока — отказ, а не номер из блока');
assert.equal(nextVerbatimId([], []), VERBATIM_ID_BASE + 1, 'первая дословная — от базы блока');
assert.equal(nextVerbatimId([VERBATIM_ID_BASE + 3], [351]), VERBATIM_ID_BASE + 4, 'от занятого внутри блока');
assert.equal(nextVerbatimId([VERBATIM_ID_BASE + 1, VERBATIM_ID_BASE + 2], []), VERBATIM_ID_BASE + 3,
  'занятые в блоке пропускаются, номер растёт за максимумом');
const worker = nextWorkerId([351]);
const verbatim = nextVerbatimId([], [worker]);
assert.ok(worker < VERBATIM_ID_BASE && verbatim > worker, 'рабочий и дословный номера разведены по диапазонам');

console.log('ids.test: 8 проверок пройдено');
