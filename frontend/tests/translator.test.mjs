// Run with Node 22.7+ using node --test frontend/tests/translator.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPauseDetector } from '../public/translate/pauses.js';
import {
  createQueue,
  createTurn,
  sourceText,
  translationMode,
} from '../public/translate/batches.js';

function clock(t, respond) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://llm-gateway.assemblyai.com/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'fake');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'gemini-3.8-flash');
    assert.equal(body.messages[0].role, 'system');
    assert.match(body.messages[0].content, /真耶稣教会.*Véritable Jésus Église/);
    assert.match(body.messages[0].content, /Sabbath.*安息日.*sabbat/);
    assert.equal(body.messages.at(-1).role, 'user');
    return respond(JSON.parse(body.messages.at(-1).content), options.signal);
  });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
}

function ok(data) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] });
}
function queue() {
  return createQueue('fake', { changed() {}, idle() {}, failed: assert.fail });
}

test('the translation request includes all ten TJC beliefs and church vocabulary', async (t) => {
  let prompt;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    prompt = JSON.parse(options.body).messages[0].content;
    return ok({ zh: '你好', fr: 'Bonjour' });
  });
  const q = queue();
  q.add('Hello', () => true);
  t.mock.timers.tick(150);
  await new Promise((resolve) => setImmediate(resolve));
  const terms = [
    'Ten Basic Beliefs | 十大信条 | dix croyances fondamentales',
    'Jesus Christ | 耶稣基督 | Jésus-Christ',
    'one true God | 独一的真神 | Dieu unique et véritable',
    'Holy Bible | 圣经 | Sainte Bible',
    'True Jesus Church or TJC | 真耶稣教会 | Véritable Jésus Église',
    'water baptism | 水浸 | baptême d’eau',
    'Holy Spirit | 圣灵 | Saint-Esprit',
    'footwashing (sacrament) | 洗脚礼 | lavement des pieds',
    'Holy Communion | 圣餐 | Sainte Cène',
    'Sabbath | 安息日 | sabbat',
    'salvation | 救恩 | salut',
    'Second Coming of the Lord | 主再来 | seconde venue du Seigneur',
    'spiritual convocation | 灵恩会 | assemblée spirituelle',
    'unleavened bread | 无酵饼 | pain sans levain',
    'regeneration (new birth) | 重生 | nouvelle naissance',
    'remission of sins | 赦罪 | pardon des péchés',
    "apostolic church (of the apostles' time) | 使徒时代的教会 | Église apostolique",
    'latter rain | 晚雨 | pluie de l’arrière-saison',
    'speak in tongues | 说灵言 | parler en langues',
    'have a part with the Lord | 与主有分 | avoir part avec le Seigneur',
  ];
  for (const term of terms) assert.ok(prompt.includes(term), term);
  q.close();
});

test('single-user pacing keeps up with short phrases within 30 requests per minute', async (t) => {
  const calls = [];
  const tick = clock(t, (texts) => {
    calls.push(Date.now());
    return ok(
      Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, { zh: text, fr: text }])),
    );
  });
  const q = queue();
  let done = 0;
  for (let step = 0; step < 650; step++) {
    if (step < 600 && step % 10 === 0) {
      const text = 'phrase ' + step;
      q.add(text, (data) => {
        assert.deepEqual(data, { zh: text, fr: text });
        done++;
        return true;
      });
    }
    await tick(100);
  }
  assert.equal(done, 60);
  assert.ok(calls[1] - calls[0] <= 2200);
  for (const time of calls)
    assert.ok(calls.filter((at) => time - 60000 < at && at <= time).length <= 30);
});

test('a 429 keeps the first turn and batches it with new turns after Retry-After', async (t) => {
  const calls = [];
  const tick = clock(t, (texts) => {
    calls.push(texts);
    if (calls.length === 1)
      return new Response(null, { status: 429, headers: { 'Retry-After': '18' } });
    return ok({ 1: { zh: '乙', fr: 'B' }, 0: { zh: '甲', fr: 'A' } });
  });
  const q = queue();
  const result = [];
  const update = (data) => result.push(data.fr);
  q.add('one', update);
  await tick(150);
  q.add('two', update);
  await tick(17999);
  assert.equal(calls.length, 1);
  await tick(1600);
  assert.deepEqual(calls[1], { 0: 'one', 1: 'two' });
  assert.deepEqual(result, ['A', 'B']);
  assert.equal(q.busy(), false);
});

test('malformed and partial replies retry only the affected turns', async (t) => {
  const inputs = [];
  const tick = clock(t, (texts) => {
    inputs.push(texts);
    if (inputs.length === 1) return ok({ 0: { fr: 'OK', zh: '好' }, 1: { fr: 'Oui' } });
    if (inputs.length === 2) return Response.json({ choices: [] });
    return ok({ zh: '是', fr: 'Oui' });
  });
  const q = queue();
  q.add('OK', () => true);
  let answer;
  q.add('Yes', (data) => {
    answer = data;
    return Boolean(data?.zh && data?.fr);
  });
  await tick(150);
  await tick(2200);
  await tick(2200);
  assert.deepEqual(inputs.slice(1), [{ 0: 'Yes' }, { 0: 'Yes' }]);
  assert.equal(answer.zh, '是');
  assert.equal(q.busy(), false);
});

test('closing aborts pending requests and prevents further translations', async (t) => {
  let started = 0;
  let signal;
  const tick = clock(t, (_, s) => {
    started++;
    signal = s;
    return new Promise((_, reject) =>
      s.addEventListener('abort', () => reject(new Error('closed'))),
    );
  });
  const q = queue();
  q.add('one', assert.fail);
  await tick(150);
  q.add('two', assert.fail);
  q.close();
  await tick(30000);
  assert.ok(signal.aborted);
  assert.equal(started, 1);
  assert.equal(q.busy(), false);
});
test('a continuously revised phrase gets translated even if the final signal never arrives', async (t) => {
  const calls = [];
  const tick = clock(t, (texts) => {
    calls.push(texts[0]);
    return ok({ zh: '中文 ' + texts[0], fr: 'fr ' + texts[0] });
  });
  const shown = {};
  const turn = createTurn(queue(), 7000, (lang, value) => {
    shown[lang] = value;
  });
  for (let i = 1; i <= 9; i++) {
    turn.preview('draft ' + i);
    await tick(1000);
  }
  await tick(150);
  assert.deepEqual(calls, ['draft 9']);
  assert.deepEqual(shown, { zh: '中文 draft 9', fr: 'fr draft 9' });
  turn.preview('draft 10');
  turn.finish('final wording');
  await tick(2200);
  await tick(15000);
  assert.deepEqual(calls, ['draft 9', 'final wording']);
  assert.deepEqual(shown, { zh: '中文 final wording', fr: 'fr final wording' });
});

test('a corrected final turn supersedes a late preview and unchanged finals are sent only once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const q = {
    add(text, update) {
      calls.push({ text, update });
    },
  };
  const shown = {};
  const turn = createTurn(q, 7000, (lang, value) => {
    shown[lang] = value;
  });
  turn.preview('first');
  t.mock.timers.tick(9000);
  turn.finish('second');
  calls[1].update({ zh: '二', fr: 'deux' });
  calls[0].update({ zh: '一', fr: 'un' });
  assert.deepEqual(shown, { zh: '二', fr: 'deux' });
  const same = createTurn(q, 7000, assert.fail);
  same.preview('unchanged');
  t.mock.timers.tick(9000);
  same.finish('unchanged');
  const cancelled = createTurn(q, 7000, assert.fail);
  cancelled.preview('discarded');
  cancelled.cancel();
  t.mock.timers.tick(10000);
  assert.deepEqual(
    calls.map((c) => c.text),
    ['first', 'second', 'unchanged'],
  );
});

test('a stuck network request cannot block later English turns even when abort is ignored', async (t) => {
  let attempts = 0;
  const tick = clock(t, () => {
    if (++attempts === 1) return new Promise(() => {});
    return ok({ 0: { zh: '甲', fr: 'A' }, 1: { zh: '乙', fr: 'B' } });
  });
  const q = queue();
  const result = [];
  const update = (data) => {
    if (data) result.push(data.fr);
    return Boolean(data);
  };
  q.add('one', update);
  await tick(150);
  q.add('two', update);
  await tick(12000);
  await tick(150);
  assert.equal(attempts, 2);
  assert.deepEqual(result, ['A', 'B']);
  assert.equal(q.busy(), false);
});

test('seven-second turns keep translating after six minutes without duplicate calls', async (t) => {
  let completed = 0;
  const tick = clock(t, () => ok({ zh: '中文', fr: 'français' }));
  const q = queue();
  for (let i = 0; i < 55; i++) {
    const turn = createTurn(q, 7000, (lang) => {
      if (lang === 'fr') completed++;
    });
    turn.preview('another phrase');
    await tick(7000);
    turn.finish('another phrase');
    await tick(150);
  }
  assert.equal(completed, 55);
  assert.equal(q.busy(), false);
});

test('Mandarin is retained once even with English repeats, stale language labels and mixed turns', () => {
  const events = [
    { transcript: '弟兄姐妹，安息日平安！', language_code: 'zh' },
    { transcript: 'Happy Sabbath!', language_code: 'zh' },
    { transcript: '欢迎参加SSC。Welcome to SSC.' },
    { transcript: 'Please turn to John 3:16. 我们一起祷告。', language_code: 'en' },
    { transcript: 'Let us pray together.' },
    { transcript: '请翻到约翰福音3章16节。' },
  ];
  assert.deepEqual(events.map((event) => sourceText(event, 'zh')).filter(Boolean), [
    '弟兄姐妹，安息日平安！',
    '欢迎参加SSC。',
    '我们一起祷告。',
    '请翻到约翰福音3章16节。',
  ]);
});

test('English first skips Mandarin repetitions even when consecutive English turns split a sentence', () => {
  const turns = ['Welcome to SSC.', '欢迎参加SSC。', 'Let us', 'pray together. 我们一起祷告。'];
  assert.deepEqual(turns.map((transcript) => sourceText({ transcript }, 'en')).filter(Boolean), [
    'Welcome to SSC.',
    'Let us',
    'pray together.',
  ]);
  assert.equal(sourceText({ transcript: 'Happy Sabbath! 安息日平安！' }, 'en'), 'Happy Sabbath!');
  assert.equal(sourceText({ transcript: 'Read John 3:16.' }, null), 'Read John 3:16.');
});

test('interpreter mode requests and accepts only French without retrying for Chinese', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const prompts = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    prompts.push(JSON.parse(options.body).messages[0].content);
    return ok({ fr: 'Bon sabbat !' });
  });
  for (const source of ['zh', 'en']) {
    const q = createQueue('fake', {
      mode: translationMode(source),
      changed() {},
      failed: assert.fail,
      idle() {},
    });
    const shown = {};
    const turn = createTurn(q, 7000, (lang, value) => {
      shown[lang] = value;
    });
    turn.finish(source === 'zh' ? '安息日平安' : 'Happy Sabbath');
    t.mock.timers.tick(150);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(q.busy(), false);
    assert.deepEqual(shown, { fr: 'Bon sabbat !' });
    assert.match(prompts.at(-1), /French \(fr\) only/);
    assert.match(prompts.at(-1), /真耶稣教会.*Véritable Jésus Église/);
    assert.doesNotMatch(prompts.at(-1), /"zh":/);
    q.close();
  }
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /English speech/);
  assert.match(prompts[0], /Mandarin Chinese speech/);
});
test('live direction and output changes preserve queued phrases, retries and pacing', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { messages } = JSON.parse(options.body);
    const prompt = messages[0].content;
    const speech = JSON.parse(messages.at(-1).content);
    calls.push({ prompt, speech, time: Date.now() });
    if (calls.length === 1) return new Response(null, { status: 503 });
    if (calls.length === 2) return ok({ fr: 'Bonjour', en: 'Hello' });
    if (calls.length === 3) return ok({ fr: 'Merci', zh: '谢谢' });
    return ok({ fr: 'Au revoir' });
  });

  const zh = translationMode('zh', true);
  const en = translationMode('en', true);
  const q = createQueue('fake', { mode: zh, changed() {}, failed: assert.fail, idle() {} });
  const lines = [];
  function add(text, mode) {
    const row = {};
    lines.push(row);
    const turn = createTurn(
      q,
      7000,
      (lang, value) => {
        row[lang] = value;
      },
      mode,
    );
    turn.finish(text);
  }
  add('你好', zh);
  add('Thank you', en);
  add('Goodbye', translationMode('en', false));
  for (const ms of [150, 2150, 2150, 2150]) {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(
    calls.map((c) => c.speech),
    [{ 0: '你好' }, { 0: '你好' }, { 0: 'Thank you' }, { 0: 'Goodbye' }],
  );
  assert.equal(calls[0].prompt, calls[1].prompt);
  assert.match(calls[1].prompt, /Mandarin Chinese speech.*French .*English \(en\)/);
  assert.match(calls[2].prompt, /English speech.*French .*Simplified Chinese/);
  assert.match(calls[3].prompt, /French \(fr\) only/);
  assert.ok(calls.slice(1).every((call, i) => call.time - calls[i].time >= 2150));
  assert.deepEqual(lines, [
    { fr: 'Bonjour', en: 'Hello' },
    { fr: 'Merci', zh: '谢谢' },
    { fr: 'Au revoir' },
  ]);
  assert.equal(q.busy(), false);
  q.close();
});

test('short hand-offs survive room noise, while clicks and brief dips do not split a phrase', () => {
  for (const rate of [16000, 44100, 48000]) {
    const pause = createPauseDetector(rate);
    function feed(count, rms) {
      return Array.from({ length: count }, () => pause(rms, rate / 20)).filter(Boolean).length;
    }
    assert.equal(feed(40, 0.00035), 0);
    assert.equal(feed(2, 0.06), 0);
    assert.equal(feed(10, 0.003), 0);
    assert.equal(feed(20, 0.06), 0);
    assert.equal(feed(4, 0.003), 0);
    assert.equal(feed(1, 0.003), 1);
    assert.equal(feed(8, 0.04), 0);
    assert.equal(feed(8, 0.002), 0);
    assert.equal(feed(30, 0.04), 0);
    assert.equal(feed(5, 0.002), 1);
  }
});

test('recent context is bounded, separate from text to translate, and reset on a speaker change', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { messages } = JSON.parse(options.body);
    requests.push(messages);
    return ok({ fr: 'OK' });
  });
  const mode = translationMode('zh', false, { literal: false });
  const q = createQueue('fake', { mode, changed() {}, failed: assert.fail, idle() {} });
  for (const text of ['第一句', '第二句', '第三句', '第四句', '第五句', 'Another speaker']) {
    q.add(
      text,
      () => true,
      text.startsWith('Another') ? translationMode('en', false, { literal: false }) : mode,
    );
    await t.mock.timers.tick(2200);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(requests.length, 6);
  assert.equal(requests[0].length, 2);
  assert.match(requests[4][1].content, /第二句 第三句 第四句/);
  assert.doesNotMatch(requests[4][1].content, /第一句|第五句/);
  assert.equal(requests[4][1].role, 'user');
  assert.deepEqual(JSON.parse(requests[4].at(-1).content), { 0: '第五句' });
  assert.equal(requests[5].length, 2);
  q.close();
});

test('Gemini defaults to Literal and isolates retries and context when switching styles', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) return new Response(null, { status: 503 });
    return ok({ fr: 'Bonjour' });
  });
  const q = queue();
  const literal = translationMode('zh');
  const context = translationMode('zh', false, { literal: false });
  for (const source of [null, 'en', 'zh', 'group'])
    assert.equal(translationMode(source).literal, true);
  q.add('祷告', (answer) => Boolean(answer?.fr), literal);
  q.add('平安', () => true, context);
  q.add('我说', () => true, literal);
  q.add('今天', () => true, context);
  for (const ms of [150, 2150, 2150, 2150, 2150]) {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(calls.length, 5);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].model, 'gemini-3.8-flash');
  assert.equal(calls[0].reasoning_effort, 'low');
  assert.match(calls[2].messages[0].content, /resolve clear homophones/);
  for (const body of calls) {
    assert.equal(body.model, 'gemini-3.8-flash');
    assert.equal(body.messages.length, 2);
    assert.equal(body.response_format.type, 'json_object');
    assert.match(body.messages[0].content, /Ten Basic Beliefs/);
  }
  assert.match(calls[3].messages[0].content, /literally and independently/);
  assert.doesNotMatch(calls[3].messages[0].content, /resolve clear homophones/);
  assert.deepEqual(JSON.parse(calls[3].messages[1].content), { 0: '我说' });
  assert.equal(q.busy(), false);
  q.close();
});

test('group mode keeps both speakers and translates in either direction in one batch', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const mode = translationMode('group');
  assert.deepEqual(mode.targets, ['en', 'fr']);
  const lines = [{}, {}, {}];
  const speech = ['À quelle heure ?', 'At nine.', 'Okay, merci.'];
  let request;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    request = JSON.parse(options.body);
    return ok({
      0: { source: 'fr', en: 'What time?', fr: 'Do not rewrite' },
      1: { source: 'en', en: 'Do not rewrite', fr: 'À neuf heures.' },
      2: { source: 'mixed', en: 'Okay, thanks.', fr: 'Bien, merci.' },
    });
  });
  const q = createQueue('fake', { mode, changed() {}, idle() {}, failed: assert.fail });
  speech.forEach((transcript, i) => {
    const text = sourceText({ transcript }, mode.source);
    assert.equal(text, transcript);
    createTurn(q, 7000, (lang, value) => {
      lines[i][lang] = value;
    }).finish(text);
  });
  t.mock.timers.tick(150);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(request.messages[0].content, /English and French group/);
  assert.deepEqual(lines, [
    { en: 'What time?', fr: speech[0] },
    { en: speech[1], fr: 'À neuf heures.' },
    { en: 'Okay, thanks.', fr: 'Bien, merci.' },
  ]);
  assert.equal(q.busy(), false);
  q.close();
});
