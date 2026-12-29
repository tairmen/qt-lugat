const { createHash } = require('node:crypto');
const { detectDirection } = require('./text-mode');

function clip(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
}

function limitCodePoints(text, maxPoints) {
  const chars = Array.from(String(text || ''));
  return chars.length <= maxPoints ? chars.join('') : chars.slice(0, maxPoints - 1).join('') + '…';
}

function cardId(kind, key) {
  return `${kind}_${createHash('sha1').update(String(key)).digest('hex').slice(0, 20)}`;
}

function toDictionaryCards(result, maxResults = 10) {
  const rawItems = result.exact && result.exact.length ? result.exact : (result.suggestions || []);
  const isSuggestion = !(result.exact && result.exact.length);
  const source = result.source || 'word';
  const cards = [];
  const seen = new Set();

  for (const item of rawItems) {
    if (cards.length >= maxResults) break;
    let title;
    let description;
    let messageText;
    let dedupeKey;

    if (source === 'word') {
      const entry = item.entry || item;
      if (!entry || !entry.word || !entry.translation) continue;
      dedupeKey = `w:${entry.word}|${entry.translation}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      title = `${isSuggestion ? '≈ ' : ''}${clip(entry.word, 60)}`;
      description = clip(entry.translation, 100);
      messageText = `📖 ${entry.word}\n${entry.translation}`;
    } else {
      if (!item.term || !item.entry || !item.entry.word || !item.entry.translation) continue;
      dedupeKey = `t:${item.term}|${item.entry.word}|${item.entry.translation}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      title = `${isSuggestion ? '≈ ' : ''}${clip(`${item.term} → ${item.entry.word}`, 70)}`;
      description = clip(item.entry.translation, 100);
      messageText = `📖 ${item.term} — ${item.entry.word}\n${item.entry.translation}`;
    }

    cards.push({
      type: 'article',
      id: cardId('dict', dedupeKey),
      title,
      description,
      input_message_content: { message_text: limitCodePoints(messageText, 3500) }
    });
  }
  return cards;
}

function registerInlineMode({ bot, loadDictionary, findMatches, buildIndex, translator = null, now = Date.now,
  indexTtlMs = 60000, aiTimeoutMs = 12000, aiCooldownMs = 10000, aiDailyCap = 100 } = {}) {
  let cachedIndex = null;
  let indexExpires = 0;
  let loadingIndex = null;
  const aiCache = new Map();
  const aiUsers = new Map();
  let aiDay = '';
  let aiDailyRequests = 0;

  async function getIndex() {
    if (cachedIndex && now() < indexExpires) return cachedIndex;
    if (!loadingIndex) {
      loadingIndex = loadDictionary()
        .then(entries => {
          const built = buildIndex(entries);
          cachedIndex = built;
          indexExpires = now() + indexTtlMs;
          return built;
        })
        .finally(() => { loadingIndex = null; });
    }
    try {
      return await loadingIndex;
    } catch (error) {
      // Serve last known dictionary rather than breaking inline search on a temporary DB hiccup.
      if (cachedIndex) return cachedIndex;
      throw error;
    }
  }

  async function translateInline(text, userId) {
    const target = detectDirection(text);
    const key = `${target}:${text.toLowerCase()}`;
    const cached = aiCache.get(key);
    if (cached && cached.expires > now()) return cached.result;
    if (!translator) return null;

    const time = now();
    for (const [id, ts] of aiUsers) if (time - ts >= aiCooldownMs) aiUsers.delete(id);
    const lastUserRequest = aiUsers.get(userId);
    if (lastUserRequest !== undefined && time - lastUserRequest < aiCooldownMs) return null;

    const today = new Date(time).toISOString().slice(0, 10);
    if (today !== aiDay) { aiDay = today; aiDailyRequests = 0; }
    if (aiDailyRequests >= aiDailyCap) return null;

    aiUsers.set(userId, time);
    aiDailyRequests++;
    let timer;
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), aiTimeoutMs); });
      const result = await Promise.race([
        Promise.resolve(translator.translate({ text, target, userId })).catch(() => null),
        timeout
      ]);
      const clean = typeof result === 'string' ? result.trim() : '';
      if (!clean) return null;
      const limited = limitCodePoints(clean, 4000);
      if (aiCache.size >= 200) aiCache.delete(aiCache.keys().next().value);
      aiCache.set(key, { result: limited, expires: time + 600000 });
      return limited;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  bot.on('inline_query', query => {
    Promise.resolve().then(async () => {
      if (!query || !query.id) return;
      const rawQuery = String(query.query || '').slice(0, 256);
      const userId = (query.from && query.from.id) || 0;
      const baseOptions = { cache_time: 60, is_personal: false };

      try {
        const aiMatch = rawQuery.trim().match(/^ai[\s:]+([\s\S]+)$/i);
        if (aiMatch) {
          const aiText = aiMatch[1].trim().slice(0, 2000);
          if (aiText && /\p{L}/u.test(aiText)) {
            const translated = await translateInline(aiText, userId);
            if (translated) {
              const target = detectDirection(aiText);
              const card = {
                type: 'article',
                id: cardId('ai', `${target}:${aiText.toLowerCase()}`),
                title: `✨ AI: ${clip(translated, 70)}`,
                description: `Машинный перевод (${target === 'crh' ? 'на крымскотатарский' : 'на русский'}) — нажмите, чтобы отправить`,
                input_message_content: { message_text: translated }
              };
              await bot.answerInlineQuery(query.id, [card], { cache_time: 120, is_personal: false });
              return;
            }
            // Rate-limited or timed out: never cache a failure on Telegram for minutes.
            await bot.answerInlineQuery(query.id, [], {
              cache_time: 1, is_personal: true,
              switch_pm_text: 'Открыть перевод в личном чате',
              switch_pm_parameter: 'inline'
            });
            return;
          }
        }

        const q = rawQuery.trim();
        if (!q) {
          await bot.answerInlineQuery(query.id, [], {
            ...baseOptions,
            cache_time: 30,
            switch_pm_text: 'Словарь и AI-перевод в личном чате',
            switch_pm_parameter: 'inline'
          });
          return;
        }

        const index = await getIndex();
        const result = findMatches(index, q);
        const cards = toDictionaryCards(result, 10);
        await bot.answerInlineQuery(query.id, cards, cards.length ? baseOptions : {
          cache_time: 15, is_personal: false,
          switch_pm_text: 'Перевести этот текст в личном чате',
          switch_pm_parameter: 'inline'
        });
      } catch {
        console.error('Inline query failed.');
        await bot.answerInlineQuery(query.id, [], { cache_time: 1, is_personal: true }).catch(() => {});
      }
    }).catch(() => {
      console.error('Inline query handler failed.');
    });
  });

  return { toDictionaryCards };
}

module.exports = { registerInlineMode, toDictionaryCards };
