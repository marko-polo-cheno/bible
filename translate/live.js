import { createPauseDetector } from './pauses.js?v=10';
import { createQueue, createTurn, sourceText, translationMode } from './batches.js?v=14';

const $ = (id) => document.getElementById(id);
const key = $('key'),
  start = $('start'),
  test = $('test'),
  scroller = $('scroll');
const transcript = $('transcript');
function queueStatus(message) {
  $('queue').hidden = !message;
  $('queue').textContent = message;
}

const rows = new Map();
let active = null;

function selectedMode() {
  const source = $('group').checked ? 'group' : $('interpreted').checked ? $('source').value : null;
  return translationMode(source, $('output').value === 'both', {
    literal: $('style').value === 'literal',
  });
}

function showMode() {
  const mode = selectedMode();
  $('style-note').textContent = mode.literal
    ? 'Translates each phrase without earlier captions. Changes apply to the next phrase.'
    : 'Uses recent phrases to clarify names and Bible terms. Changes apply to the next phrase.';
  $('standard').hidden = Boolean(mode.source);
  const interpreted = $('interpreted').checked;
  $('source-line').hidden = !interpreted;
  $('interval').hidden = interpreted;
  $('fixed-interval').hidden = !interpreted;
  $('group-info').hidden = mode.source !== 'group';
  $('both').textContent = mode.source === 'zh' ? 'French + English' : 'French + Chinese';
  if (active && !active.test && !active.stopping) active.mode = mode;
  if (!rows.size || active?.started) showLanguages(mode);
  render($('status').textContent);
}

function captionLanguages(mode) {
  return mode.source === 'group' ? mode.targets : [mode.source ?? 'en', ...mode.targets];
}

function showLanguages(mode) {
  const languages = captionLanguages(mode);
  for (const lang of ['en', 'zh', 'fr']) {
    const title = $(lang + '-title');
    title.hidden = !languages.includes(lang);
    title.style.order = languages.indexOf(lang);
  }
}

$('mode').onchange = showMode;

function error(message = '') {
  $('error').textContent = message;
  $('error').hidden = !message;
}

function render(status) {
  const running = !!active,
    testing = active?.test,
    stopping = active?.stopping;
  $('status').textContent = status;
  document.body.classList.toggle('active', Boolean(active?.started));
  key.disabled = running && !testing;
  key.placeholder = key.disabled ? 'Session key in memory' : 'Enter your AssemblyAI key';
  for (const id of ['solo', 'interpreted', 'group', 'interval'])
    $(id).disabled = running && !testing;
  for (const id of ['source', 'output', 'style']) $(id).disabled = Boolean(stopping);
  start.disabled = Boolean((!running || testing) && !key.value.trim());
  start.classList.toggle('stop', running && !testing);
  start.querySelector('span').textContent = stopping
    ? 'Cancel'
    : running && !testing
      ? 'Stop'
      : 'Start';
  test.disabled = running && !testing;
  test.querySelector('span').textContent = testing ? 'End test' : 'Test mic';
  $('empty').querySelector('h2').textContent = testing
    ? 'Testing microphone'
    : running
      ? status
      : 'Ready when you are';
  const interpreted = $('interpreted').checked;
  const language = $('source').value === 'zh' ? 'Mandarin' : 'English';
  $('empty').querySelector('p').textContent = testing
    ? 'Speak and watch the level above. Audio stays on this device.'
    : $('group').checked
      ? 'Take turns speaking English or French. Both languages appear automatically.'
      : running
        ? interpreted
          ? 'Listening for ' + language + '. The interpreter’s repeat is skipped.'
          : 'English captions appear first, followed by both translations.'
        : interpreted
          ? 'The original caption appears first. The interpreter’s repeat is skipped.'
          : 'Enter your key, press Start and speak English.';
}

function latest() {
  scroller.scrollTop = scroller.scrollHeight;
}
scroller.onscroll = () => {
  $('latest').hidden = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
};
$('latest').onclick = latest;

function caption(s, event) {
  const id = event.turn_order;
  if (!Number.isInteger(id)) return;
  // Snapshot the direction on the first event, even for skipped interpreter turns.
  if (s.turnId !== id) {
    s.turnId = id;
    s.turnMode = s.mode;
  }
  // If a final turn was lost, keep its last preview for translation.
  if (s.preview && id > s.preview.id) finalize(s, s.preview);
  let row = rows.get(id);
  const follow = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
  if (row?.final) return;
  const mode = row?.mode ?? s.turnMode;
  const spoken = sourceText(event, mode.source);
  if (mode.source && !spoken && event.transcript?.trim()) {
    // A draft may resolve to the other language once the turn completes.
    if (row && !row.final && event.end_of_turn) {
      row.turn.cancel();
      row.el.remove();
      rows.delete(id);
      if (s.preview === row) s.preview = null;
      $('empty').hidden = rows.size > 0;
      $('copy').disabled = !rows.size;
    }
    return;
  }
  if (!row && !spoken) return;
  if (!row) {
    const el = document.createElement('article');
    row = { id, el, mode, lines: {} };
    if (mode.source === 'group') {
      row.original = line('Live', 'und');
      row.lines.live = row.original;
    }
    for (const lang of captionLanguages(mode)) {
      row.lines[lang] = line(lang.toUpperCase(), lang === 'zh' ? 'zh-Hans' : lang);
    }
    if (row.original) {
      for (const lang of mode.targets) row.lines[lang].parentElement.hidden = true;
    }
    function line(label, lang) {
      const p = el.appendChild(document.createElement('p'));
      p.lang = lang;
      p.appendChild(document.createElement('b')).textContent = label;
      const span = p.appendChild(document.createElement('span'));
      span.textContent = '…';
      return span;
    }
    row.turn = createTurn(
      s.queue,
      s.interval,
      (lang, value, failed) => {
        const follow = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
        if (row.original) {
          if (failed) row.failed = true;
          row.lines[lang].parentElement.hidden = false;
        }
        row.lines[lang].textContent = value;
        if (
          row.original &&
          !row.failed &&
          mode.targets.every((l) => !row.lines[l].parentElement.hidden)
        )
          row.original.parentElement.hidden = true;
        if (follow) latest();
      },
      mode,
    );
    el.className = 'draft';
    transcript.append(el);
    rows.set(id, row);
    $('empty').hidden = true;
    $('copy').disabled = false;
  }
  if (spoken) {
    row.text = spoken;
    if (row.original) {
      if (row.original.textContent !== spoken) {
        row.original.parentElement.hidden = false;
        row.failed = false;
        for (const lang of mode.targets) row.lines[lang].parentElement.hidden = true;
      }
      row.original.textContent = spoken;
    } else row.lines[mode.source ?? 'en'].textContent = spoken;
  }
  s.preview = row;
  if (event.end_of_turn) finalize(s, row);
  else {
    // Some partials can arrive without a matching SpeechStarted or final turn.
    s.deadline ??= (s.frames * 1000) / s.ctx.sampleRate + s.interval;
    row.turn.preview(row.text);
  }
  if (follow) latest();
}

function finalize(s, row) {
  if (!row || row.final) return;
  row.final = true;
  row.el.className = '';
  if (s.preview === row) s.preview = null;
  row.turn.finish(row.text);
}

async function temporaryToken(s) {
  const headers = { Authorization: key.value.trim(), 'Content-Type': 'application/json' };
  key.value = '';
  s.queue = createQueue(headers.Authorization, {
    mode: s.mode,
    changed: queueStatus,
    failed(message) {
      if (active !== s) return;
      error(message);
      stop(s, true);
    },
    idle() {
      if (s.closed) finish(s);
    },
  });
  const response = await fetch('https://token.assemblyai.com/v1/token', {
    method: 'POST',
    headers,
    signal: s.abort.signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    body: JSON.stringify({ product: 'streaming', expires_in_seconds: 60 }),
  });
  if (response.status === 429)
    throw new Error('Too many sessions starting. Wait a minute and try again.');
  if (!response.ok)
    throw new Error('Check your AssemblyAI key and account access, then try again.');
  const data = await response.json();
  if (!data.token) throw new Error('AssemblyAI did not return a session token.');
  return data.token;
}

function stopMic(s) {
  s.node?.disconnect();
  s.source?.disconnect();
  s.stream?.getTracks().forEach((track) => track.stop());
  if (s.ctx && s.ctx.state !== 'closed') s.ctx.close().catch(() => {});
  $('level').value = 0;
}

function finish(s, message) {
  if (active !== s) return;
  active = null;
  s.preview?.turn.cancel();
  s.queue?.close();
  queueStatus('');
  clearTimeout(s.timeout);
  clearTimeout(s.drain);
  clearInterval(s.clock);
  s.abort.abort();
  stopMic(s);
  s.ws?.close();
  if (!s.test) {
    key.value = '';
    rows.forEach((row) => {
      for (const line of Object.values(row.lines)) {
        if (line.textContent === '…') line.textContent = 'Translation interrupted';
      }
    });
  }
  if (message) error(message);
  render('Ready');
}

function terminate(s) {
  if (s.terminated || active !== s) return;
  s.terminated = true;
  if (s.ws?.readyState !== WebSocket.OPEN) return finish(s);
  s.timeout = setTimeout(
    () => finish(s, 'Session close was not confirmed. Check AssemblyAI usage.'),
    4000,
  );
  s.ws.send('{"type":"Terminate"}');
}

// Close the billed audio stream first. Pending text may finish independently.
function streamEnded(s, message) {
  if (active !== s || s.closed) return;
  if (!s.started || s.cancelled) return finish(s, message);
  if (message) error(message);
  clearTimeout(s.timeout);
  clearTimeout(s.drain);
  clearInterval(s.clock);
  stopMic(s);
  s.closed = s.stopping = true;
  finalize(s, s.preview);
  if (!s.queue.busy()) return finish(s);
  render('Finishing');
  s.drain = setTimeout(
    () => finish(s, 'Some translations are still pending. Session ended.'),
    28000,
  );
}

function stop(s, immediate = false) {
  if (active !== s) return;
  s.stopping = true;
  clearInterval(s.clock);
  stopMic(s);
  render('Stopping');
  if (immediate) {
    s.cancelled = true;
    s.queue?.close();
    if (s.closed) return finish(s);
  }
  if (s.test || !s.started || immediate || !s.speaking) return terminate(s);
  if (s.deadline != null && s.ws.readyState === WebSocket.OPEN)
    s.ws.send('{"type":"ForceEndpoint"}');
  s.drain = setTimeout(() => terminate(s), 1500);
}

function stream(s, token) {
  const query = new URLSearchParams({
    token,
    speech_model: 'assemblyai-stt-3-7-realtime',
    sample_rate: String(s.ctx.sampleRate),
    ...(s.mode.source
      ? {
          language_detection: 'true',
          prompt:
            s.mode.source === 'group'
              ? 'An English and French group conversation. People take turns in either language. Transcribe each speaker in the language spoken.'
              : 'A True Jesus Church Bible study with a consecutive interpreter. Mandarin Chinese and English alternate rapidly, sometimes in one utterance. Chinese Union Version vocabulary includes 圣经、圣殿、耶和华的殿、自有永有者、作王、列王纪、约阿施、大卫、所罗门、洗脚礼、彼此赦免、圣灵.',
          min_turn_silence: '320',
          max_turn_silence: '480',
        }
      : { language_codes: '["en"]', mode: 'min_latency' }),
    vad_threshold: $('sensitive').checked ? '0.12' : '0.2',
  });
  const ws = (s.ws = new WebSocket('wss://streaming.assemblyai.com/v3/ws?' + query));
  ws.onclose = () =>
    streamEnded(
      s,
      s.stopping
        ? 'Session close was not confirmed. Check AssemblyAI usage.'
        : 'Connection ended. Check your network and AssemblyAI access.',
    );
  ws.onmessage = ({ data }) => {
    if (active !== s || s.closed) return;
    const msg = JSON.parse(data);
    if (s.cancelled && msg.type !== 'Termination') return;
    switch (msg.type) {
      case 'Begin':
        if (s.stopping) return terminate(s);
        clearTimeout(s.timeout);
        rows.clear();
        showLanguages(s.mode);
        transcript.replaceChildren();
        $('copy').disabled = true;
        $('empty').hidden = false;
        $('clock').textContent = '00:00';
        s.started = Date.now();
        s.clock = setInterval(() => {
          const seconds = Math.floor((Date.now() - s.started) / 1000);
          $('clock').textContent = [Math.floor(seconds / 60), seconds % 60]
            .map((x) => String(x).padStart(2, '0'))
            .join(':');
        }, 500);
        render('Live');
        break;
      case 'SpeechStarted':
        s.speaking = true;
        if (Number.isFinite(msg.timestamp)) s.deadline = msg.timestamp + s.interval;
        break;
      case 'Turn':
        s.speaking = !msg.end_of_turn;
        if (msg.end_of_turn) s.deadline = null;
        caption(s, msg);
        if (s.stopping && !s.speaking) terminate(s);
        break;
      case 'Termination':
        streamEnded(s);
        break;
      case 'Error':
        error('AssemblyAI could not process this stream. Check your account and try again.');
        stop(s, true);
        break;
    }
  };
}

async function begin(testing) {
  if (window.top !== window.self || active || (!testing && !key.value.trim())) return;
  error();
  const s = (active = {
    test: testing,
    mode: selectedMode(),
    abort: new AbortController(),
    frames: 0,
    interval: $('interpreted').checked ? 15000 : Number($('interval').value) * 1000,
  });
  render('Connecting');
  try {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode)
      throw new Error('Use a current browser with microphone support over HTTPS.');
    const ctx = (s.ctx = new AudioContext());
    const resumed = ctx.resume();
    const tracks = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, autoGainControl: false },
    });
    if (active !== s) {
      tracks.getTracks().forEach((track) => track.stop());
      return;
    }
    s.stream = tracks;
    tracks.getAudioTracks()[0].onended = () => {
      if (active === s) {
        error('Microphone disconnected.');
        stop(s, true);
      }
    };
    await resumed;
    await ctx.audioWorklet.addModule('./translate/microphone.js?v=10');
    if (active !== s) return;
    const node = (s.node = new AudioWorkletNode(ctx, 'microphone', {
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { sensitive: $('sensitive').checked },
    }));
    s.source = ctx.createMediaStreamSource(tracks);
    s.source.connect(node).connect(ctx.destination);
    const pause = s.mode.source ? createPauseDetector(ctx.sampleRate) : null;
    node.port.onmessage = ({ data: { pcm, peak, rms } }) => {
      if (active !== s || s.stopping) return;
      $('level').value = Math.max(0, 60 + 20 * Math.log10(peak || 0.00001));
      if (testing || !s.started || s.ws.readyState !== WebSocket.OPEN) return;
      if (s.ws.bufferedAmount > ctx.sampleRate * 6) {
        error('Connection is too slow. Please restart.');
        stop(s, true);
        return;
      }
      s.ws.send(pcm.buffer);
      s.frames += pcm.length;
      if (
        pause?.(rms, pcm.length) ||
        (s.deadline != null && (s.frames * 1000) / ctx.sampleRate >= s.deadline)
      ) {
        s.deadline = null;
        s.ws.send('{"type":"ForceEndpoint"}');
      }
    };
    node.onprocessorerror = () => {
      if (active === s) {
        error('Microphone processing stopped.');
        stop(s, true);
      }
    };
    if (testing) {
      s.started = Date.now();
      render('Mic test');
      return;
    }
    s.timeout = setTimeout(() => {
      error('Connection timed out. Please try again.');
      stop(s, true);
    }, 15000);
    const token = await temporaryToken(s);
    if (active === s) stream(s, token);
  } catch (e) {
    finish(
      s,
      e.name === 'NotAllowedError'
        ? 'Allow microphone access in your browser and try again.'
        : e.constructor === Error
          ? e.message
          : 'Could not start. Check your microphone and connection.',
    );
  }
}

key.oninput = () => render(active?.test ? 'Mic test' : 'Ready');
key.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.repeat && !start.disabled) start.click();
};
start.onclick = () => {
  if (active?.test) finish(active);
  if (active) stop(active, !!active.stopping);
  else begin(false);
};
test.onclick = () => (active ? stop(active) : begin(true));
$('sensitive').onchange = ({ target }) => {
  active?.node?.port.postMessage(target.checked);
  if (active?.ws?.readyState === WebSocket.OPEN) {
    active.ws.send(
      JSON.stringify({ type: 'UpdateConfiguration', vad_threshold: target.checked ? 0.12 : 0.2 }),
    );
  }
};
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(
      [...rows.values()]
        .map((row) =>
          Object.values(row.lines)
            .filter((line) => !line.parentElement.hidden)
            .map((line) => line.textContent)
            .join('\n'),
        )
        .join('\n\n'),
    );
    $('copy').textContent = 'Copied';
    setTimeout(() => ($('copy').textContent = 'Copy'), 1500);
  } catch {
    error('Select the text to copy captions manually.');
  }
};
function leave() {
  key.value = '';
  if (active) {
    stop(active, true);
    if (active) finish(active);
  }
}
window.addEventListener('pagehide', leave);
window.addEventListener('pageshow', () => {
  if (!active && window.top === window.self) {
    key.value = '';
    showMode();
  }
});
if (window.top !== window.self) {
  key.disabled = true;
  test.disabled = true;
  error('Open Live Translator in its own tab.');
}
