const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTextTranslator, selectGlossary } = require('../text-translator');
const { registerTextMode, detectDirection } = require('../text-mode');

const entries = [
  { word: 'яблоко', translation: 'alma', language: 'R' },
  { word: 'alma', translation: 'яблоко', language: 'Q' },
  { word: 'добрый день', translation: 'selâm', language: 'R' }
];
const success = text => ({ ok: true, json: async () => ({ status: 'completed', output: [
  { type: 'message', content: [{ type: 'output_text', text }] }
] }) });

test('glossary respects direction, punctuation, phrase priority and size limits', () => {
  assert.equal(selectGlossary(entries, 'Добрый день! Яблоко.', 'crh')[0].word, 'добрый день');
  assert.deepEqual(selectGlossary(entries, 'alma', 'ru'), [{ word: 'alma', translation: 'яблоко' }]);
  assert.deepEqual(selectGlossary(entries, 'alma', 'crh'), []);
  const many = Array.from({ length: 100 }, () => ({ word: 'alma', language: 'Q', translation: 'x'.repeat(900) }));
  assert.ok(JSON.stringify(selectGlossary(many, 'alma', 'ru')).length < 10100);
});

test('request keeps instructions separate, disables storage, caches and throttles', async () => {
  let calls = 0;
  let clock = 100000;
  const translator = createTextTranslator({ apiKey: 'test-only', now: () => clock,
    loadDictionary: async () => entries,
    fetchImpl: async (url, options) => {
      calls++;
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const body = JSON.parse(options.body);
      assert.equal(body.store, false);
      assert.equal(JSON.parse(body.input).dictionary[0].word, 'яблоко');
      return success('alma');
    }
  });
  const input = { text: 'яблоко', target: 'crh', userId: 1 };
  assert.equal(await translator.translate(input), 'alma');
  await assert.rejects(translator.translate(input), /10 секунд/);
  clock += 11000;
  assert.equal(await translator.translate(input), 'alma');
  assert.equal(calls, 1);
  await assert.rejects(translator.translate({ ...input, text: 'x'.repeat(2001) }), /2000/);
});

test('API failures and truncated output are not returned as translations or cached', async () => {
  let clock = 100000;
  let calls = 0;
  const translator = createTextTranslator({ apiKey: 'test-only', now: () => clock,
    loadDictionary: async () => [], fetchImpl: async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 429 };
      if (calls === 2) return { ok: true, json: async () => ({ status: 'incomplete', output: [] }) };
      return success('готово');
    }
  });
  const input = { text: 'test', target: 'ru', userId: 1 };
  await assert.rejects(translator.translate(input), /баланс/);
  clock += 11000;
  await assert.rejects(translator.translate(input), /полный перевод/);
  clock += 11000;
  assert.equal(await translator.translate(input), 'готово');
});

test('busy users cannot submit concurrent paid requests; network failure releases lock', async () => {
  let rejectFetch;
  const translator = createTextTranslator({ apiKey: 'test-only', loadDictionary: async () => [],
    fetchImpl: () => new Promise((resolve, reject) => { rejectFetch = reject; }) });
  const input = { text: 'test', target: 'ru', userId: 1 };
  const first = translator.translate(input);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(translator.translate(input), /ещё выполняется/);
  rejectFetch(new Error('private provider details'));
  await assert.rejects(first, error => !error.message.includes('private') && /позже/.test(error.message));
});

test('falls back to OpenCode Go when OpenAI fails and only returns text blocks', async () => {
  let clock = 100000;
  const urls = [];
  const translator = createTextTranslator({ apiKey: 'openai-test', opencodeApiKey: 'go-test',
    opencodeModel: 'qwen3.8-flash', now: () => clock, loadDictionary: async () => entries,
    fetchImpl: async (url, options) => {
      urls.push(url);
      if (url === 'https://api.openai.com/v1/responses') return { ok: false, status: 401 };
      assert.equal(url, 'https://opencode.ai/inference/go/anthropic/v1/messages');
      assert.equal(options.headers.Authorization, 'Bearer go-test');
      assert.equal(options.headers['User-Agent'], 'lugat-bot/1.0');
      assert.ok(options.headers['x-opencode-session']);
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'qwen3.8-flash');
      assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 1024 });
      assert.equal(body.max_tokens, 4096);
      assert.ok(body.system.includes('Crimean Tatar'));
      assert.equal(JSON.parse(body.messages[0].content).text, 'яблоко');
      return { ok: true, json: async () => ({ type: 'message', stop_reason: 'end_turn', content: [
        { type: 'thinking', thinking: 'internal reasoning' },
        { type: 'text', text: 'alma' }
      ] }) };
    }
  });
  const input = { text: 'яблоко', target: 'crh', userId: 1 };
  const first = await translator.translate({ ...input, details: true });
  assert.equal(first.result, 'alma');
  assert.equal(first.model, 'qwen3.8-flash');
  assert.equal(first.cached, false);
  assert.ok(!first.result.includes('internal reasoning'));
  clock += 11000;
  assert.equal(await translator.translate(input), 'alma');
  assert.deepEqual(urls, [
    'https://api.openai.com/v1/responses',
    'https://opencode.ai/inference/go/anthropic/v1/messages'
  ]);
});

test('works with only OpenCode Go configured and falls back on network errors', async () => {
  const urls = [];
  const goOnly = createTextTranslator({ apiKey: '', opencodeApiKey: 'go-only', opencodeThinkingBudget: 0,
    loadDictionary: async () => [],
    fetchImpl: async (url, options) => {
      urls.push(url);
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'gpt-6-luna');
      assert.deepEqual(body.thinking, { type: 'disabled' });
      return { ok: true, json: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }) };
    } });
  assert.equal(await goOnly.translate({ text: 'hi', target: 'crh', userId: 1 }), 'ok');
  assert.deepEqual(urls, ['https://opencode.ai/inference/go/anthropic/v1/messages']);

  let calls = 0;
  const both = createTextTranslator({ apiKey: 'openai-test', opencodeApiKey: 'go-test', loadDictionary: async () => [],
    fetchImpl: async url => {
      calls++;
      if (url === 'https://api.openai.com/v1/responses') throw new Error('socket hang up');
      return { ok: true, json: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'fallback ok' }] }) };
    } });
  assert.equal(await both.translate({ text: 'hi', target: 'crh', userId: 1 }), 'fallback ok');
  assert.equal(calls, 2);
});

test('throws a safe error when every configured provider fails', async () => {
  const translator = createTextTranslator({ apiKey: 'openai-test', opencodeApiKey: 'go-test',
    loadDictionary: async () => [], fetchImpl: async url => {
      if (url === 'https://api.openai.com/v1/responses') return { ok: false, status: 429 };
      return { ok: true, json: async () => ({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'cut' }] }) };
    } });
  await assert.rejects(translator.translate({ text: 'hi', target: 'ru', userId: 1 }),
    error => error.name === 'Error' && /полный перевод/.test(error.message) && !error.message.includes('cut'));
});

test('Telegram mode auto-translates plain text without /text, supports locking direction and dictionary opt-out', async () => {
  const commands = [];
  const messages = [];
  const requests = [];
  const bot = { onText: (regex, fn) => commands.push({ regex, fn }), on() {},
    sendMessage: async (id, text) => messages.push(text) };
  const mode = registerTextMode({ bot, translator: { translate: async input => { requests.push(input); return 'alma'; } } });

  assert.equal(detectDirection('Привет!'), 'crh');
  assert.equal(detectDirection('Salam dostum'), 'ru');

  // Plain text without any /text command is auto-translated with detected direction.
  assert.equal(mode.handle({ chat: { id: 10 }, from: { id: 2 }, text: 'Добрый день' }), true);
  assert.equal(mode.handle({ chat: { id: 10 }, from: { id: 2 }, text: 'Men kitap oquyım.' }), true);
  // Non-letters, empty text and commands are not auto-translated.
  assert.equal(mode.handle({ chat: { id: 10 }, from: { id: 2 }, text: '12345 ?!' }), false);
  assert.equal(mode.handle({ chat: { id: 10 }, from: { id: 2 }, text: '   ' }), false);
  assert.equal(mode.handle({ chat: { id: 10 }, from: { id: 2 }, text: '/start' }), false);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(r => [r.text, r.target]), [['Добрый день', 'crh'], ['Men kitap oquyım.', 'ru']]);

  // Explicit command with inline text still works and locks direction.
  const message = { chat: { id: 10 }, from: { id: 1 }, text: '/text crh яблоко\nяблоко' };
  const command = commands.find(c => c.regex.test(message.text));
  await command.fn(message, message.text.match(command.regex));
  assert.equal(requests.at(-1).text, 'яблоко\nяблоко');
  assert.equal(mode.handle({ ...message, from: { id: 3 }, text: 'test' }), true);
  assert.equal(mode.handle({ ...message, text: 'Latin text locked to crh' }), true);

  // /dictionary opts back into pure dictionary lookup for plain messages.
  const dictionary = commands.find(c => c.regex.test('/dictionary'));
  await dictionary.fn(message);
  assert.equal(mode.handle({ ...message, text: 'test' }), false);

  // /text with no arguments returns to automatic detection.
  const textCmd = commands.find(c => c.regex.test('/text'));
  await textCmd.fn(message, ['/text']);
  assert.equal(mode.handle({ ...message, text: 'test' }), true);
  assert.ok(messages.some(text => text.includes('Машинный перевод')));
});

test('daily cap prevents additional paid calls', async () => {
  let calls = 0;
  const translator = createTextTranslator({ apiKey: 'test-only', loadDictionary: async () => [],
    fetchImpl: async () => { calls++; return success('ok'); } });
  for (let i = 0; i < 200; i++) {
    await translator.translate({ text: `input ${i}`, target: 'ru', userId: i });
  }
  await assert.rejects(translator.translate({ text: 'extra', target: 'ru', userId: 201 }), /Дневной лимит/);
  assert.equal(calls, 200);
});

test('rules and confirmed examples enter prompts and invalidate previously cached answers', async () => {
  let version = 1;
  let exampleText = 'Подтверждённый вариант';
  let calls = 0;
  const translator = createTextTranslator({ apiKey: 'test-only', loadDictionary: async () => [],
    loadContext: async () => ({ rules: `Правило ${version}`, version, examples: [{ source_text: 'текст', translated_text: exampleText }] }),
    fetchImpl: async (url, options) => {
      calls++;
      const body = JSON.parse(options.body);
      assert.ok(body.instructions.includes(`Правило ${version}`));
      assert.equal(JSON.parse(body.input).confirmed_examples[0].translated_text, exampleText);
      return success(`Ответ ${calls}`);
    } });
  const input = { text: 'текст', target: 'crh', details: true };
  assert.equal((await translator.translate({ ...input, userId: 1 })).cached, false);
  assert.equal((await translator.translate({ ...input, userId: 2 })).cached, true);
  version++;
  assert.equal((await translator.translate({ ...input, userId: 3 })).rulesVersion, 2);
  assert.equal(calls, 2);
  exampleText = 'Исправленный вариант';
  assert.equal((await translator.translate({ ...input, userId: 4 })).result, 'Ответ 3');
});

test('error report stores source and output, but only for the requesting user', async () => {
  let command;
  let callback;
  let callbackData;
  const saved = [];
  const bot = {
    onText(regex, fn) { if (regex.test('/text crh hi')) command = fn; },
    on(event, fn) { callback = fn; },
    async sendMessage(id, text, options) { if (options) callbackData = options.reply_markup.inline_keyboard[0][0].callback_data; },
    async answerCallbackQuery() {}
  };
  registerTextMode({ bot, translator: { translate: async () => 'selâm' }, pool: {},
    logReport: async (pool, report) => saved.push(report) });
  await command({ chat: { id: 10 }, from: { id: 1 } }, ['', 'crh', 'привет']);
  await callback({ id: 'a', data: callbackData, message: { chat: { id: 10 } }, from: { id: 2 } });
  assert.equal(saved.length, 0);
  await callback({ id: 'b', data: callbackData, message: { chat: { id: 10 } }, from: { id: 1 } });
  assert.equal(saved.length, 1);
  assert.match(saved[0].word, /привет/);
  assert.match(saved[0].word, /selâm/);
});

test('text mode persists translation details and routes reports through durable history', async () => {
  let command;
  let callback;
  let button;
  const stored = [];
  const acknowledgements = [];
  const bot = {
    onText(regex, fn) { if (regex.test('/text crh hi')) command = fn; },
    on(event,fn) { callback = fn; },
    async sendMessage(id,text,options) { if (options) button = options.reply_markup.inline_keyboard[0][0].callback_data; },
    async answerCallbackQuery(id,options) { acknowledgements.push(options.text); }
  };
  const historyId = 'aed698df-eabc-49a2-961d-5593f6e4b05a';
  const history = {
    async record(data) { stored.push(data); return historyId; },
    async report(id,chatId,userId) { return id === historyId && chatId === 10 && userId === 1; }
  };
  const translator = { translate: async () => ({ result:'selâm', model:'test-model', rulesVersion:3, cached:true }) };
  registerTextMode({ bot, translator, history });
  await command({ chat:{ id:10 },from:{ id:1 } }, ['', 'crh', 'привет']);
  assert.equal(stored[0].rulesVersion,3);
  assert.equal(stored[0].cached,true);
  assert.equal(stored[0].result,'selâm');
  // Re-register to simulate losing all in-memory report entries on restart.
  registerTextMode({ bot, translator, history });
  await callback({ id:'callback',data:button,message:{ chat:{ id:10 } },from:{ id:1 } });
  assert.ok(acknowledgements[0].includes('Спасибо'));
});
