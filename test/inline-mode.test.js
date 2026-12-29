const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerInlineMode, toDictionaryCards } = require('../inline-mode');

const entries = [
  { word: 'яблоко', translation: 'alma\nяблоня - alma ağacı', language: 'R' },
  { word: 'яблоко', translation: 'alma\nяблоня - alma ağacı', language: 'R' },
  { word: 'alma', translation: 'яблоко', language: 'Q' }
];

function setup({ translator = null, nowRef = { t: 100000 }, loader = async () => entries } = {}) {
  let handler;
  const answers = [];
  const bot = {
    on(event, fn) { if (event === 'inline_query') handler = fn; },
    async answerInlineQuery(id, results, options) { answers.push({ id, results, options }); return true; }
  };
  registerInlineMode({
    bot, translator, now: () => nowRef.t,
    loadDictionary: loader,
    buildIndex: list => ({ entries: list }),
    findMatches: (index, q) => {
      const exact = index.entries.filter(e => e.word.toLowerCase() === q.toLowerCase());
      if (exact.length) return { source: 'word', exact, suggestions: [] };
      return { source: 'word', exact: [], suggestions: index.entries.filter(e => e.word.startsWith(q.slice(0, 2).toLowerCase())) };
    }
  });
  return { answers, run: async query => { handler(query); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); return answers.at(-1); } };
}

test('dictionary inline cards dedupe, format valid articles and cache index for 60s', async () => {
  let loads = 0;
  const nowRef = { t: 100000 };
  const { answers, run } = setup({ nowRef, loader: async () => { loads++; return entries; } });

  const a1 = await run({ id: 'q1', query: 'яблоко', from: { id: 1 } });
  assert.equal(a1.id, 'q1');
  assert.equal(a1.results.length, 1); // duplicate row deduped
  assert.equal(a1.results[0].type, 'article');
  assert.equal(a1.results[0].title, 'яблоко');
  assert.ok(a1.results[0].input_message_content.message_text.includes('alma'));
  assert.equal(a1.options.cache_time, 60);
  assert.equal(loads, 1);

  await run({ id: 'q2', query: 'ябло', from: { id: 2 } });
  assert.equal(loads, 1); // cached index reused across users

  nowRef.t += 61000;
  await run({ id: 'q3', query: 'яблоко', from: { id: 1 } });
  assert.equal(loads, 2); // refreshed after TTL
  assert.equal(answers.length, 3);
});

test('cards are unique and never exceed Telegram text limits', () => {
  const long = 'x'.repeat(6000);
  const cards = toDictionaryCards({ source: 'word', exact: [{ word: 'a'.repeat(200), translation: long }], suggestions: [] });
  assert.equal(cards.length, 1);
  assert.ok(Array.from(cards[0].input_message_content.message_text).length <= 3500);
  assert.ok(cards[0].id.length <= 64);
  assert.ok(cards[0].title.length <= 65);
});

test('empty and no-match queries use switch-to-PM button and short caching', async () => {
  const { run } = setup();
  const empty = await run({ id: 'e1', query: '   ', from: { id: 1 } });
  assert.deepEqual(empty.results, []);
  assert.ok(empty.options.switch_pm_text);
  assert.equal(empty.options.switch_pm_parameter, 'inline');

  const none = await run({ id: 'e2', query: 'zzzzzz', from: { id: 1 } });
  assert.deepEqual(none.results, []);
  assert.ok(none.options.switch_pm_text);
});

test('ai prefix calls translator with auto direction, caches and throttles per user', async () => {
  let calls = 0;
  const inputs = [];
  const translator = { translate: async input => { calls++; inputs.push(input); return input.target === 'crh' ? 'Selâm!' : 'Привет!'; } };
  const { run } = setup({ translator });

  const r1 = await run({ id: 'ai1', query: 'ai Привет', from: { id: 7 } });
  assert.equal(r1.results.length, 1);
  assert.equal(r1.results[0].input_message_content.message_text, 'Selâm!');
  assert.ok(r1.results[0].title.startsWith('✨ AI:'));
  assert.equal(inputs[0].target, 'crh');
  assert.equal(inputs[0].userId, 7);

  // Identical text is served from cache, bypassing cooldown.
  const r2 = await run({ id: 'ai2', query: 'ai Привет', from: { id: 7 } });
  assert.equal(r2.results[0].input_message_content.message_text, 'Selâm!');
  assert.equal(calls, 1);

  // New text inside cooldown is rate-limited without calling AI, cached only 1s by Telegram.
  const r3 = await run({ id: 'ai3', query: 'ai Another text', from: { id: 7 } });
  assert.deepEqual(r3.results, []);
  assert.equal(r3.options.cache_time, 1);
  assert.equal(calls, 1);

  // Different user is not throttled by first user, Latin -> Russian.
  const r4 = await run({ id: 'ai4', query: 'ai Salam', from: { id: 8 } });
  assert.equal(r4.results[0].input_message_content.message_text, 'Привет!');
  assert.equal(inputs.at(-1).target, 'ru');
});

test('AI failure or timeout falls back safely without leaking or caching long', async () => {
  const failing = { translate: async () => { throw new Error('secret provider details'); } };
  const { run } = setup({ translator: failing });
  const r = await run({ id: 'f1', query: 'ai Привет', from: { id: 3 } });
  assert.deepEqual(r.results, []);
  assert.equal(r.options.cache_time, 1);
  assert.ok(JSON.stringify(r).includes('switch_pm_text'));
});

test('Telegram answerInlineQuery rejection never escapes handler', async () => {
  let handler;
  const bot = {
    on(event, fn) { if (event === 'inline_query') handler = fn; },
    async answerInlineQuery() { throw new Error('QUERY_ID_INVALID'); }
  };
  registerInlineMode({ bot, loadDictionary: async () => entries, buildIndex: l => ({ entries: l }), findMatches: () => ({ source: 'word', exact: entries, suggestions: [] }) });
  handler({ id: 'dead', query: 'яблоко', from: { id: 1 } });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
});
