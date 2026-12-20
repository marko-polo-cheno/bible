// Run with Node 22.7+ using node --test frontend/tests/translator.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueue, spacing } from '../public/translate/batches.js';

function clock(t, respond) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://llm-gateway.assemblyai.com/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'fake');
    return respond(JSON.parse(JSON.parse(options.body).messages[1].content), options.signal);
  });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
}

function ok(data) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] });
}
function queue(users = 6) {
  return createQueue('fake', users, { changed() {}, idle() {}, failed: assert.fail });
}

test('six independent sessions stay inside 30 requests per rolling minute, preserving all phrases', async (t) => {
  const calls = [];
  const tick = clock(t, (texts) => {
    calls.push(Date.now());
    return ok(
      Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, { zh: text, fr: text }])),
    );
  });
  const tabs = Array.from({ length: 6 }, () => queue());
  let done = 0;
  for (let step = 0; step < 1450; step++) {
    if (step < 1200 && step % 20 === 0) {
      tabs.forEach((tab, i) => {
        const text = 'user ' + i + ' phrase ' + step;
        tab.add(text, (data) => {
          assert.deepEqual(data, { zh: text, fr: text });
          done++;
          return true;
        });
      });
    }
    await tick(100);
  }
  assert.equal(done, 360);
  for (const time of calls)
    assert.ok(calls.filter((at) => time - 60000 < at && at <= time).length <= 30);
  for (let n = 1; n <= 6; n++) assert.ok(Math.ceil(60000 / spacing(n)) * n <= 30);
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
  const q = queue(1);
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
