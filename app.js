// Margaret's 42 seconds: the page everyone in the room follows.
// Three calls are made by hand (the reading, the verdict, the walk back).
// Everything else the "system" writes, and shows that it wrote it.

import { DEFAULT_BASE_URL, fetchToken, liveTransport, newRunTag, referencesIn } from './engine.js';
import { createPracticeServer } from './sim.js';
import * as story from './story.js';
import { TEMPLATES, TIER_COPY, redFlag, ruleReply, ruleVerdict, validReading } from './rules.js';
import { AI_ENDPOINT } from './config.js';

const $ = (id) => document.getElementById(id);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === false || value === null || value === undefined) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return el;
}

const session = {
  get: (key) => { try { return sessionStorage.getItem(key) || ''; } catch { return ''; } },
  set: (key, value) => { try { sessionStorage.setItem(key, value); } catch { /* private window */ } },
};

const fresh = () => ({
  mode: null, // 'practice' | 'live'
  choosing: null,
  base: DEFAULT_BASE_URL,
  token: '',
  transport: null,
  tag: newRunTag(),
  cast: {},
  castBusy: false,
  created: [], // { resource, label, by }
  calls: 0,
  error: {},
  reading: { systolic: 182, diastolic: 110 },
  rounds: [], // { reading, obs, sent, verdict, risk, events, busy, done }
  lastOutbound: null,
  replyText: '',
  replies: [],
  replyBusy: false,
  walk: { started: false, tasks: null, trail: [], requests: 0, foundReading: false, foundJudge: false, everything: null, busy: false },
  sort: {},
  briefSeen: new Set(),
  briefOpen: null,
  cleaning: false,
  cleaned: false,
  form: { id: session.get('m42.id'), secret: session.get('m42.secret') },
});

let S = fresh();
let aiCode = session.get('m42.code');
const browserId = session.get('m42.browser') || (() => { const id = Math.random().toString(36).slice(2, 12); session.set('m42.browser', id); return id; })();
const anyBusy = () => S.castBusy || S.replyBusy || S.cleaning || S.walk.busy || S.rounds.some((r) => r.busy);
let aiReady = false;
const aiBase = AI_ENDPOINT.replace(/\/+$/, '');

const nowIso = () => new Date().toISOString();
const idOf = (resource) => `${resource.resourceType}/${resource.id}`;
const round = () => S.rounds[S.rounds.length - 1] || null;
const sceneReady = () => story.CAST.every((member) => S.cast[member.key]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const KIND = { patient: 'Patient', doctor: 'Practitioner', cuff: 'Device', ai: 'Device', rules: 'Device', condition: 'Condition', baseline: 'Observation' };

// ---------- talking to the FHIR server ----------

async function fhir(method, path, body) {
  const request = {
    method,
    url: `${S.base}/fhir/R4/${path}`,
    headers: body ? { 'Content-Type': 'application/fhir+json' } : {},
    body: body ? JSON.stringify(body) : null,
  };
  const started = performance.now();
  let status = 0;
  let json = null;
  try {
    let response = await S.transport(request);
    if (response.status === 401 && S.mode === 'live' && S.form.id) {
      S.token = await fetchToken(S.base, S.form.id, S.form.secret); // the token ran out mid session
      response = await S.transport(request);
    }
    status = response.status;
    json = response.json;
  } catch (err) {
    json = { resourceType: 'OperationOutcome', issue: [{ diagnostics: `Could not reach the server (${err.message}). Check your connection.` }] };
  }
  S.calls += 1;
  return { method, path, status, json, ms: Math.round(performance.now() - started), ok: status >= 200 && status < 300 };
}

const diagnostics = (res) => res.json?.issue?.map((i) => i.diagnostics || i.details?.text).filter(Boolean).join(' ') || `The server answered ${res.status}.`;

async function create(resource, label, by) {
  const res = await fhir('POST', resource.resourceType, resource);
  if (!res.ok || !res.json?.id) throw new Error(diagnostics(res));
  S.created.push({ resource: res.json, label, by });
  renderRecord();
  renderStatus();
  return { saved: res.json, res };
}

// ---------- talking to the AI side ----------

async function askAi(path, payload) {
  if (!aiBase || !aiReady) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 11000);
  try {
    const response = await fetch(`${aiBase}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' }, // a "simple" request: no preflight round trip
      body: JSON.stringify({ code: aiCode, client: browserId, ...payload }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const offline = () => (aiBase && aiReady ? { source: 'rules', reason: 'unreachable' } : { source: 'practice', reason: 'no-endpoint' });

async function getVerdict(reading) {
  const live = await askAi('/triage', { reading, baseline: story.BASELINE });
  if (live?.tier && TIER_COPY[live.tier] && typeof live.probability === 'number') return live;
  await pause(650);
  return { ...ruleVerdict(reading, story.BASELINE), ...offline() };
}

async function getRouting(text) {
  const live = await askAi('/reply', { text });
  if (live && !live.redFlag && TEMPLATES[live.templateId] && ['reassuring', 'unclear', 'concerning'].includes(live.category)) return live;
  await pause(650);
  return { ...ruleReply(text), ...offline() };
}

function sourceLine(result) {
  if (result.source === 'model') {
    const raised = result.raisedByFloor ? ` The model said "${result.modelTier}". The safety floor raised it. A model may raise a tier, never lower it.` : '';
    return `Live model (${result.model}), answered in ${(result.ms / 1000).toFixed(1)} s.${raised}`;
  }
  if (result.reason === 'model-slow') return 'The live model took too long, so the built in rules answered. The night does not wait for a model.';
  if (result.reason === 'slow-down' || result.reason === 'budget') return 'The live model is rate limited right now, so the built in rules answered.';
  if (result.source === 'rules') return 'The live model could not be reached, so the built in rules answered.';
  return 'Answered by the built in rules (no live model in this mode).';
}

// ---------- small pieces of UI ----------

/** JSON laid out for a projector: anything short stays on one line. */
function pretty(value, depth) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const inline = Array.isArray(value)
    ? `[${value.map((v) => pretty(v, 99)).join(', ')}]`
    : `{ ${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pretty(v, 99)}`).join(', ')} }`;
  if (depth >= 99 || (depth > 0 && inline.length <= 74 - depth * 2)) return inline;
  const pad = '  '.repeat(depth + 1);
  const end = '  '.repeat(depth);
  return Array.isArray(value)
    ? `[\n${value.map((v) => pad + pretty(v, depth + 1)).join(',\n')}\n${end}]`
    : `{\n${Object.entries(value).map(([k, v]) => `${pad}${JSON.stringify(k)}: ${pretty(v, depth + 1)}`).join(',\n')}\n${end}}`;
}

/** Pretty JSON where chosen values are highlighted and every reference can be followed. */
function jsonView(value, { marks = [], onRef = null } = {}) {
  const text = pretty(value, 0);
  const pre = h('pre');
  const markPattern = marks.length ? new RegExp(`(${marks.map((m) => String(m).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g') : null;
  const plain = (chunk) => {
    if (!markPattern) return pre.append(chunk);
    return chunk.split(markPattern).forEach((piece, index) => pre.append(index % 2 ? h('mark', {}, piece) : piece));
  };
  let cursor = 0;
  for (const match of text.matchAll(/"reference": "([A-Za-z]+\/[\w.-]+)"/g)) {
    plain(text.slice(cursor, match.index));
    pre.append('"reference": "');
    pre.append(onRef
      ? h('button', { class: 'ref', type: 'button', title: `GET ${match[1]}`, onclick: () => onRef(match[1]) }, match[1])
      : h('span', { class: 'ref static' }, match[1]));
    pre.append('"');
    cursor = match.index + match[0].length;
  }
  plain(text.slice(cursor));
  return pre;
}

function reqLine(method, path) {
  return h('div', { class: 'reqline' }, h('span', { class: `method ${method}` }, method), h('span', { class: 'path' }, `/fhir/R4/${path}`));
}

function resultLine(res, extra) {
  const word = res.status === 201 ? ' Created' : res.ok ? ' OK' : '';
  return h('div', { class: 'result' },
    h('span', { class: `badge ${res.ok ? 'ok' : 'bad'}` }, `${res.status || 'ERR'}${word}`),
    h('span', { class: 'muted' }, `${res.ms} ms`),
    extra);
}

const thinking = (text) => h('span', { class: 'thinking' }, h('i'), h('i'), h('i'), text);
const locked = (text, href, linkText) => h('div', { class: 'locked' }, text, ' ', h('a', { href }, linkText));
const errorBox = (key) => (S.error[key] ? h('p', { class: 'error', role: 'alert' }, S.error[key]) : null);
const eventList = (events) => (events.length ? h('ul', { class: 'events' }, events.map((event) => h('li', {},
  h('span', { class: 'who' }, event.who), h('span', {}, event.text),
  h('details', {}, h('summary', {}, `${event.resource.resourceType} JSON`), jsonView(event.resource))))) : null);

function fill(id, ...children) {
  $(id).replaceChildren(...children.flat(Infinity).filter(Boolean));
}

// ---------- status, nav, record ----------

function renderStatus() {
  const bits = [];
  if (S.mode === 'live') bits.push(h('span', { class: 'pill live' }, 'Your Medplum project'));
  if (S.mode === 'practice') bits.push(h('span', { class: 'pill practice' }, 'Practice mode'));
  if (aiReady) bits.push(h('span', { class: 'pill ai' }, 'Live AI'));
  if (S.mode) bits.push(h('span', { class: 'pill tag', title: 'Requests sent to the FHIR server' }, `${S.calls} requests`));
  $('status').replaceChildren(...bits);
  const done = {
    scene: sceneReady(), reading: S.rounds.some((r) => r.obs), verdict: S.rounds.some((r) => r.done),
    reply: S.replies.some((r) => r.done), walk: S.walk.foundReading && S.walk.foundJudge,
  };
  for (const link of $('nav').querySelectorAll('a')) link.classList.toggle('done', Boolean(done[link.hash.slice(1)]));
}

function renderRecord() {
  $('record-count').textContent = `${S.created.length} resource${S.created.length === 1 ? '' : 's'}`;
  $('record-empty').hidden = S.created.length > 0;
  const types = new Map(S.created.map((entry) => [idOf(entry.resource), entry.resource.resourceType]));
  $('record-list').replaceChildren(...S.created.map((entry) => {
    const points = [...new Set(referencesIn(entry.resource).map((r) => types.get(r.reference) || r.reference.split('/')[0]))];
    return h('li', { class: entry.by === 'you' ? 'by-you' : '' },
      h('div', {}, h('span', { class: 'rtype' }, entry.resource.resourceType), ' ', entry.label),
      points.length ? h('div', { class: 'points' }, `points at ${points.join(', ')}`) : null,
      h('details', {}, h('summary', {}, 'JSON'), jsonView(entry.resource)));
  }).reverse());
}

// ---------- the brief ----------

function renderBrief() {
  const phrases = story.BRIEF.filter((part) => part.resource);
  $('sentence').replaceChildren('“', ...story.BRIEF.map((part) => {
    if (!part.resource) return part.text;
    const index = phrases.indexOf(part);
    return h('button', {
      type: 'button',
      class: `${S.briefSeen.has(index) ? 'seen' : ''} ${S.briefOpen === index ? 'open' : ''}`,
      onclick: () => { S.briefSeen.add(index); S.briefOpen = index; renderBrief(); },
    }, part.text);
  }), '”');
  const cards = phrases.map((part, index) => (S.briefSeen.has(index)
    ? h('div', { class: `heard-card ${S.briefOpen === index ? 'latest' : ''}` },
      h('span', { class: 'heard-phrase' }, `“${part.text}”`),
      h('span', { class: 'heard-hears' }, part.hears),
      h('span', { class: 'chip' }, part.resource),
      h('span', { class: 'muted small' }, part.detail))
    : null));
  const all = S.briefSeen.size === phrases.length;
  $('heard').replaceChildren(
    h('p', { class: `heard-progress ${all ? 'all' : ''}` }, all
      ? 'One sentence. Six engineering decisions. Nobody wrote a ticket for any of them.'
      : `${S.briefSeen.size} of ${phrases.length} phrases translated`),
    ...cards.filter(Boolean));
}

// ---------- set up ----------

async function connectLive(clientId, clientSecret) {
  S.error.scene = '';
  S.form = { id: clientId, secret: clientSecret };
  if (!clientId || !clientSecret) { S.error.scene = 'Paste both the Client ID and the Client Secret.'; return renderScene(); }
  S.castBusy = true;
  renderScene();
  try {
    S.token = await fetchToken(S.base, clientId, clientSecret);
    S.transport = liveTransport(() => S.token);
    S.mode = 'live';
    session.set('m42.id', clientId);
    session.set('m42.secret', clientSecret);
  } catch (err) {
    S.error.scene = /failed to fetch|networkerror|load failed/i.test(err.message) ? 'Could not reach Medplum. Check your connection, or use practice mode.' : err.message;
  }
  S.castBusy = false;
  renderAll();
  if (S.mode === 'live') await setScene();
}

function startPractice() {
  S.transport = createPracticeServer();
  S.base = 'https://practice.local';
  S.mode = 'practice';
  S.error.scene = '';
  renderAll();
  return setScene();
}

async function setScene() {
  S.error.scene = '';
  S.castBusy = true;
  renderScene();
  try {
    for (const member of story.CAST) {
      if (S.cast[member.key]) continue;
      const { saved } = await create(member.build(S.cast, S.tag), member.role, 'system');
      S.cast[member.key] = saved;
      renderScene();
      if (S.mode === 'practice') await pause(140);
    }
  } catch (err) {
    S.error.scene = `Setting the scene stopped: ${err.message}`;
  }
  S.castBusy = false;
  renderAll();
}

async function checkCode(value) {
  aiCode = value.trim();
  S.error.code = '';
  aiReady = false;
  if (!aiCode) return renderAll();
  try {
    const response = await fetch(`${aiBase}/check`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ code: aiCode }) });
    aiReady = response.ok;
    if (response.status === 401) S.error.code = 'That code is not right. It is on the screen at the front.';
    else if (!response.ok) S.error.code = 'The live AI is not available right now. The lab still works with the built in rules.';
  } catch {
    S.error.code = 'Could not reach the live AI. The lab still works with the built in rules.';
  }
  if (aiReady) session.set('m42.code', aiCode);
  return renderAll();
}

function renderScene() {
  const parts = [];
  if (!S.mode) {
    parts.push(h('div', { class: 'choices' },
      h('button', { class: 'choice', type: 'button', onclick: startPractice },
        h('em', {}, 'Use this in the room'), h('strong', {}, 'Practice mode'), h('span', { class: 'muted' }, 'Instant. A small FHIR server runs inside this page. Same requests, same JSON.')),
      h('button', { class: `choice ${S.choosing === 'live' ? 'picked' : ''}`, type: 'button', onclick: () => { S.choosing = 'live'; renderScene(); } },
        h('strong', {}, 'My own Medplum project'), h('span', { class: 'muted' }, 'Real server, your own free project. Needs a sign up and an email check, so it is best done before or after the session.'))));
    if (S.choosing === 'live') {
      const id = h('input', { type: 'text', class: 'mono', autocomplete: 'off', spellcheck: 'false', value: S.form.id });
      const secret = h('input', { type: 'password', class: 'mono', autocomplete: 'off', value: S.form.secret });
      parts.push(h('form', { class: 'card stack', onsubmit: (event) => { event.preventDefault(); connectLive(id.value.trim(), secret.value.trim()); } },
        h('ol', { class: 'small' },
          h('li', {}, 'Sign up free at ', h('a', { href: 'https://app.medplum.com/register', target: '_blank', rel: 'noopener' }, 'app.medplum.com'), ' and create a project. Call it anything.'),
          h('li', {}, 'Open ', h('a', { href: 'https://app.medplum.com/admin/clients', target: '_blank', rel: 'noopener' }, 'Project, then Clients'), ', press New, give it a name and save.'),
          h('li', {}, 'Open the client you made and copy its ID and Secret into the boxes below.')),
        h('div', { class: 'fields' }, h('label', {}, 'Client ID', id), h('label', {}, 'Client Secret', secret)),
        h('div', { class: 'row' }, h('button', { type: 'submit', disabled: S.castBusy }, S.castBusy ? 'Connecting' : 'Connect and set the scene'),
          h('span', { class: 'muted small' }, 'Stuck? Practice mode has every step.'))));
    }
    parts.push(errorBox('scene'));
  } else {
    parts.push(h('p', { class: 'sub' }, S.mode === 'live'
      ? `Connected. Margaret's family name in your project is ${S.tag}, so you can spot this run.`
      : 'Practice mode. Same requests, same JSON, nothing leaves this page.'));
    parts.push(h('div', { class: 'cast' }, story.CAST.map((member) => h('div', { class: `cast-card ${S.cast[member.key] ? 'made' : ''}` },
      h('span', { class: 'chip' }, KIND[member.key]), h('strong', {}, member.role), h('span', {}, member.line)))));
    parts.push(errorBox('scene'));
    if (S.castBusy) parts.push(thinking('Writing the scene into the record'));
    else if (!sceneReady()) parts.push(h('div', { class: 'row' }, h('button', { type: 'button', onclick: setScene }, Object.keys(S.cast).length ? 'Try again' : 'Set the scene')));
    else parts.push(h('p', { class: 'good' }, `The scene is set: ${story.CAST.length} resources, each pointing at the ones before it. Now it is 23:47. `, h('a', { href: '#reading' }, 'Send the reading')));
  }
  if (aiBase) {
    const code = h('input', { type: 'text', class: 'mono', autocomplete: 'off', spellcheck: 'false', value: aiCode, placeholder: 'on the screen at the front', 'aria-label': 'Session code' });
    parts.push(h('form', { class: 'card stack', onsubmit: (event) => { event.preventDefault(); checkCode(code.value); } },
      h('h3', {}, aiReady ? 'Live AI is on' : 'Turn on the live AI'),
      h('p', { class: 'muted small' }, aiReady
        ? 'Your readings will be judged by a real model. It is given numbers only, never a name.'
        : 'Optional. With the session code, a real model judges your readings. Without it, the built in rules do.'),
      aiReady ? null : h('div', { class: 'row' }, h('div', { style: 'flex:1;min-width:200px' }, code), h('button', { type: 'submit', class: 'ghost' }, 'Use code')),
      errorBox('code')));
  }
  fill('scene-body', parts);
}

// ---------- call 1: the reading ----------

const PRESETS = [
  { label: 'A calm night', reading: { systolic: 128, diastolic: 82 } },
  { label: 'A bit high', reading: { systolic: 164, diastolic: 98 } },
  { label: '23:47', reading: { systolic: 182, diastolic: 110 } },
];

async function sendReading() {
  if (!validReading(S.reading)) {
    S.error.reading = 'A cuff could not produce that. Systolic 60 to 260, diastolic 30 to 160, and systolic has to be the larger one.';
    return renderReading();
  }
  S.error.reading = '';
  if (round()?.busy) return undefined;
  const entry = { reading: { ...S.reading }, busy: 'sending', events: [] };
  S.rounds.push(entry);
  renderAll();
  try {
    const { saved, res } = await create(story.observation(S.cast, entry.reading, nowIso()), `Reading ${entry.reading.systolic}/${entry.reading.diastolic}`, 'you');
    entry.obs = saved;
    entry.sent = res;
  } catch (err) {
    S.rounds.pop();
    S.error.reading = `The server refused the reading: ${err.message}`;
  }
  entry.busy = null;
  return renderAll();
}

function renderReading() {
  if (!sceneReady()) return fill('reading-body', locked('Set the scene first.', '#scene', 'Go to set up'));
  const preview = h('div');
  const drawPreview = () => {
    const body = story.observation(S.cast, { systolic: S.reading.systolic || 0, diastolic: S.reading.diastolic || 0 }, 'the moment you press send');
    preview.replaceChildren(jsonView(body, { marks: [`"value": ${S.reading.systolic || 0}`, `"value": ${S.reading.diastolic || 0}`] }));
  };
  const input = (key, label) => h('input', {
    type: 'number', inputmode: 'numeric', 'aria-label': label, value: S.reading[key],
    oninput: (event) => { S.reading[key] = Number.parseInt(event.target.value, 10) || 0; drawPreview(); },
  });
  drawPreview();
  const last = [...S.rounds].reverse().find((r) => r.obs);
  const busy = round()?.busy === 'sending';
  return fill('reading-body',
    h('div', { class: 'split' },
      h('div', { class: 'card dial' },
        h('div', { class: 'bp-inputs' }, input('systolic', 'Systolic'), h('span', { class: 'slash' }, '/'), input('diastolic', 'Diastolic')),
        h('div', { class: 'presets' }, PRESETS.map((preset) => h('button', { class: 'ghost small', type: 'button', onclick: () => { S.reading = { ...preset.reading }; S.error.reading = ''; renderReading(); } }, `${preset.label} · ${preset.reading.systolic}/${preset.reading.diastolic}`))),
        h('button', { class: 'big', type: 'button', disabled: busy, onclick: sendReading }, busy ? 'Sending' : 'Send the reading'),
        errorBox('reading')),
      h('div', { class: 'stack tall' }, reqLine('POST', 'Observation'), preview)),
    last ? h('div', { class: 'card stack' },
      resultLine(last.sent, h('span', {}, 'The server stored it as ', h('code', {}, idOf(last.obs)))),
      h('p', {}, `That is call one. ${last.reading.systolic}/${last.reading.diastolic} is now a fact in the record, with a time, a unit, a device and a patient. Nothing has judged it yet.`),
      h('div', { class: 'row' }, h('a', { href: '#verdict' }, 'Now ask the AI what it thinks'))) : null);
}

// ---------- call 2: the verdict ----------

async function askTheAi() {
  const entry = round();
  if (!entry?.obs || entry.busy || entry.verdict) return undefined;
  entry.busy = 'thinking';
  renderVerdict();
  entry.verdict = await getVerdict(entry.reading);
  entry.busy = null;
  return renderAll();
}

async function saveVerdict() {
  const entry = round();
  if (!entry?.obs || !entry.verdict || entry.busy || entry.done) return undefined;
  S.error.verdict = '';
  entry.busy = 'saving';
  renderVerdict();
  try {
    if (!entry.risk) {
      const { saved, res } = await create(story.riskAssessment(S.cast, entry.obs, entry.verdict, nowIso()), `Verdict: ${entry.verdict.tier}`, 'you');
      entry.risk = saved;
      entry.saved = res;
      renderVerdict();
    }
    const wrote = [entry.risk];
    if (entry.verdict.tier === 'escalate') {
      if (!entry.task) {
        entry.task = (await create(story.doctorTask(S.cast, entry.risk, nowIso()), 'Task for Dr Okafor', 'system')).saved;
        entry.events.push({ who: 'App rule: escalate means a human, tonight', text: "A stat task landed on Dr Okafor's phone. She has one hour.", resource: entry.task });
      }
      wrote.push(entry.task);
    }
    if (entry.verdict.tier !== 'routine') {
      const templateId = entry.verdict.tier === 'escalate' ? 'team-will-call' : 'recheck-15';
      if (!entry.comm) {
        entry.comm = (await create(story.messageToPatient(S.cast, S.cast.ai, templateId, nowIso()), 'Message to Margaret', 'system')).saved;
        entry.events.push({
          who: entry.verdict.tier === 'escalate' ? 'Approved message, picked not written' : 'App rule: recheck means ask the patient, not the doctor',
          text: `Margaret's phone: "${TEMPLATES[templateId]}"`, resource: entry.comm,
        });
      }
      S.lastOutbound = entry.comm;
      wrote.push(entry.comm);
    }
    const { saved: prov } = await create(story.provenance(S.cast.ai, wrote, [entry.obs, S.cast.condition, S.cast.baseline], nowIso()), 'Paper trail', 'system');
    entry.events.push({ who: 'Paper trail', text: `Provenance: the triage AI wrote ${wrote.length} resource${wrote.length === 1 ? '' : 's'}, from this reading, her history and her baseline.`, resource: prov });
    entry.done = true;
  } catch (err) {
    S.error.verdict = `Something stopped part way: ${err.message}`;
  }
  entry.busy = null;
  return renderAll();
}

function verdictCard(verdict) {
  const percent = Math.round(verdict.probability * 100);
  return h('div', { class: `verdict ${verdict.tier}` },
    h('div', { class: 'verdict-head' }, h('span', { class: 'tier' }, TIER_COPY[verdict.tier].label), h('span', {}, `${percent}% chance this needs a clinician tonight`)),
    h('div', { class: 'prob', role: 'img', 'aria-label': `Probability ${percent} percent` }, h('i', { style: `width:${percent}%` })),
    h('p', {}, verdict.rationale),
    h('p', { class: 'source' }, sourceLine(verdict)));
}

function renderVerdict() {
  if (!sceneReady()) return fill('verdict-body', locked('Set the scene first.', '#scene', 'Go to set up'));
  const entry = round();
  if (!entry?.obs) return fill('verdict-body', locked('There is no reading on the table yet.', '#reading', 'Send one'));
  const parts = [];
  const given = { reading: entry.reading, baseline: story.BASELINE, context: 'woman, 72, cardiac surgery 21 days ago' };
  parts.push(h('div', { class: 'card stack' },
    h('h3', {}, `On the table: ${entry.reading.systolic}/${entry.reading.diastolic}`),
    h('p', { class: 'muted' }, 'This is everything the AI is given. Look at what is missing: her name, her date of birth, her record id.'),
    jsonView(given),
    entry.verdict ? null : h('div', { class: 'row' },
      h('button', { class: 'big', type: 'button', disabled: Boolean(entry.busy), onclick: askTheAi }, 'Ask the triage AI'),
      entry.busy === 'thinking' ? thinking('The model is reading') : null)));
  if (entry.verdict) {
    parts.push(verdictCard(entry.verdict));
    if (!entry.risk) {
      const body = story.riskAssessment(S.cast, entry.obs, entry.verdict, 'the moment you press save');
      parts.push(h('div', { class: 'stack' },
        h('p', {}, 'Right now that verdict is just text on a screen. Make it a record. Look at ', h('strong', {}, 'performer'), ' (who judged) and ', h('strong', {}, 'basis'), ' (what it looked at).'),
        reqLine('POST', 'RiskAssessment'),
        jsonView(body, { marks: [`"probabilityDecimal": ${entry.verdict.probability}`, '"performer"', '"basis"'] }),
        h('div', { class: 'row' }, h('button', { class: 'big', type: 'button', disabled: Boolean(entry.busy), onclick: saveVerdict }, entry.busy === 'saving' ? 'Saving' : 'Write the verdict into the record'))));
    } else {
      parts.push(h('div', { class: 'card stack' },
        resultLine(entry.saved, h('span', {}, 'Stored as ', h('code', {}, idOf(entry.risk)))),
        h('p', {}, 'That is call two. The server stored the opinion and did nothing else. It does not decide for us. What happens next is our code:')));
      parts.push(eventList(entry.events));
      if (entry.busy === 'saving') parts.push(thinking('The app rules are running'));
      if (!entry.done && !entry.busy) parts.push(h('div', { class: 'row' }, h('button', { type: 'button', onclick: saveVerdict }, 'Finish the remaining steps')));
      if (entry.done) {
        if (entry.verdict.tier === 'routine') parts.push(h('p', { class: 'quiet' }, 'And then nothing happened. No task. No message. Dr Okafor is still asleep. That silence is the feature.'));
        parts.push(h('div', { class: 'row' },
          h('a', { href: '#reading' }, entry.verdict.tier === 'escalate' ? 'Try a calm reading and watch nothing happen' : 'Now try 182/110'),
          S.lastOutbound ? h('a', { href: '#reply' }, 'Margaret is typing a reply') : null,
          S.rounds.some((r) => r.verdict?.tier === 'escalate' && r.done) ? h('a', { href: '#walk' }, 'Jump to the walk back') : null));
      }
    }
  }
  parts.push(errorBox('verdict'));
  return fill('verdict-body', parts);
}

// ---------- the twist: Margaret replies ----------

const REPLY_PRESETS = [
  { label: 'Fine', text: 'I feel fine, I just could not sleep.' },
  { label: 'Unwell', text: 'A bit dizzy and sick, to be honest.' },
  { label: 'Chest pain', text: 'I had dinner and went to bed, but now there is a pain on the left side of my chest.' },
];

/** One step of a chain: made once, remembered, so a retry never writes it twice. */
async function once(entry, key, build, label, describe) {
  if (!entry[key]) {
    entry[key] = (await create(build(), label, 'system')).saved;
    entry.events.push({ ...describe(entry[key]), resource: entry[key] });
  }
  return entry[key];
}

async function sendReply(resume) {
  if (S.replyBusy) return undefined;
  let entry = resume ? S.replies[S.replies.length - 1] : null;
  if (!entry) {
    const text = S.replyText.replace(/\s+/g, ' ').trim().slice(0, 280);
    if (text.length < 2) { S.error.reply = 'Type what Margaret says first.'; return renderReply(); }
    entry = { text, events: [], before: S.lastOutbound };
    S.replies.push(entry);
  }
  S.error.reply = '';
  S.replyBusy = true;
  renderReply();
  try {
    if (!entry.reply) entry.reply = (await create(story.patientReply(S.cast, entry.text, nowIso(), entry.before), 'Margaret replies', 'system')).saved;
    const reply = entry.reply;
    const started = performance.now();
    const flag = redFlag(entry.text); // the safety rule runs first, before any model is asked
    if (flag) {
      entry.result ||= { redFlag: true, ruleLabel: flag.label, ms: Math.max(1, Math.round(performance.now() - started)) };
      renderReply();
      const comm = await once(entry, 'comm', () => story.messageToPatient(S.cast, S.cast.rules, 'emergency-now', nowIso(), reply), 'Emergency message',
        () => ({ who: 'Message a clinician approved in advance', text: `Margaret's phone: "${TEMPLATES['emergency-now']}"` }));
      const flagged = await once(entry, 'flag', () => story.chartFlag(S.cast, flag.label, nowIso()), 'Warning on her chart',
        (saved) => ({ who: 'Her chart', text: `A warning banner every clinician will see: ${saved.code.text}.` }));
      const task = await once(entry, 'task', () => story.emergencyTask(S.cast, reply, flag.label, nowIso()), 'Call her now',
        () => ({ who: "Dr Okafor's phone", text: 'A second stat task. This one has five minutes, not an hour.' }));
      await once(entry, 'prov', () => story.provenance(S.cast.rules, [comm, flagged, task], [reply], nowIso()), 'Paper trail',
        () => ({ who: 'Paper trail', text: 'Provenance: the safety rules wrote these three, because of that one message. Not the AI.' }));
    } else {
      entry.result ||= await getRouting(entry.text);
      const result = entry.result;
      renderReply();
      const comm = await once(entry, 'comm', () => story.messageToPatient(S.cast, S.cast.ai, result.templateId, nowIso(), reply), 'Message to Margaret',
        () => ({ who: 'Approved message, picked not written', text: `Margaret's phone: "${TEMPLATES[result.templateId]}"` }));
      const wrote = [comm];
      if (result.templateId === 'nurse-callback') {
        wrote.push(await once(entry, 'task', () => story.nurseTask(S.cast, reply, nowIso()), 'Nurse call back',
          () => ({ who: 'Nurse queue', text: 'An urgent task for the nursing team. Not stat, and the doctor is not woken.' })));
      }
      await once(entry, 'prov', () => story.provenance(S.cast.ai, wrote, [reply], nowIso()), 'Paper trail',
        () => ({ who: 'Paper trail', text: 'Provenance: the AI routed this, from her message.' }));
    }
    S.lastOutbound = entry.comm;
    entry.done = true;
    S.replyText = '';
  } catch (err) {
    S.error.reply = `Something stopped part way: ${err.message}`;
    if (!entry.reply) S.replies.pop();
  }
  S.replyBusy = false;
  return renderAll();
}

function renderReply() {
  if (!sceneReady()) return fill('reply-body', locked('Set the scene first.', '#scene', 'Go to set up'));
  const parts = [];
  const entry = S.replies[S.replies.length - 1];
  const stuck = entry && !entry.done && !S.replyBusy;
  const box = h('textarea', { maxlength: '280', 'aria-label': "Margaret's reply", placeholder: 'Type as Margaret', oninput: (event) => { S.replyText = event.target.value; } });
  box.value = S.replyText;
  parts.push(h('div', { class: 'card stack' },
    !entry && S.lastOutbound ? h('div', { class: 'chat' }, h('span', { class: 'bubble-label' }, "On Margaret's phone"), h('div', { class: 'bubble out' }, S.lastOutbound.payload[0].contentString)) : null,
    !entry && !S.lastOutbound ? h('p', { class: 'muted' }, 'Nobody has messaged Margaret yet, but she can still write in.') : null,
    box,
    h('div', { class: 'presets' }, REPLY_PRESETS.map((preset) => h('button', { class: 'ghost small', type: 'button', onclick: () => { S.replyText = preset.text; renderReply(); } }, preset.label))),
    h('div', { class: 'row' },
      stuck
        ? h('button', { class: 'big', type: 'button', onclick: () => sendReply(true) }, 'Finish the remaining steps')
        : h('button', { class: 'big', type: 'button', disabled: S.replyBusy, onclick: () => sendReply(false) }, S.replyBusy ? 'Sending' : 'Send as Margaret')),
    errorBox('reply')));
  if (entry) {
    parts.push(h('div', { class: 'chat' },
      entry.before ? h('div', { class: 'bubble out' }, entry.before.payload[0].contentString) : null,
      h('div', { class: 'bubble in' }, entry.text)));
    if (entry.result?.redFlag) {
      parts.push(h('div', { class: 'alarm', role: 'alert' },
        h('strong', {}, `Safety rule fired: ${entry.result.ruleLabel}`),
        h('p', {}, `Decided in ${entry.result.ms} ms. The model was never asked. Some decisions are too important to leave to a probability.`),
        h('p', { class: 'source' }, 'The rule is blunt on purpose. "I have no chest pain" fires it too. A safety rule may be wrong in one direction only.')));
    } else if (entry.result) {
      parts.push(h('div', { class: 'card stack' },
        h('p', {}, h('strong', {}, `Read as ${entry.result.category}. `), entry.result.rationale || ''),
        h('p', { class: 'source' }, sourceLine(entry.result))));
    } else if (S.replyBusy) parts.push(thinking('Checking the safety rules, then the model'));
    if (entry.comm) parts.push(h('div', { class: 'chat' }, h('div', { class: 'bubble out' }, entry.comm.payload[0].contentString)));
    parts.push(eventList(entry.events));
    if (entry.done) parts.push(h('div', { class: 'row' }, h('a', { href: '#walk' }, 'Six months later, someone asks why')));
  }
  return fill('reply-body', parts);
}

// ---------- call 3: the walk back ----------

function noteVisit(resource) {
  if (resource.resourceType === 'Observation' && S.rounds.some((r) => r.obs?.id === resource.id)) S.walk.foundReading = true;
  const via = S.walk.trail[S.walk.trail.length - 2]?.resource.resourceType;
  if (resource.resourceType === 'Device' && via === 'Provenance' && (resource.id === S.cast.ai.id || resource.id === S.cast.rules.id)) S.walk.foundJudge = true;
}

async function startWalk() {
  const W = S.walk;
  W.busy = true;
  S.error.walk = '';
  renderWalk();
  const path = `Task?patient=Patient/${S.cast.patient.id}&_sort=-authored-on&_count=20`;
  const res = await fhir('GET', path);
  W.busy = false;
  if (!res.ok) { S.error.walk = diagnostics(res); return renderAll(); }
  W.started = true;
  W.requests += 1;
  W.firstRes = res;
  W.firstPath = path;
  W.tasks = (res.json.entry || []).map((entry) => entry.resource).filter((r) => r?.resourceType === 'Task');
  W.trail = [];
  return renderAll();
}

function openStep(resource, via, res) {
  S.walk.trail.push({ resource, via, res });
  noteVisit(resource);
  renderAll();
}

async function follow(reference) {
  const W = S.walk;
  if (W.busy) return;
  W.busy = true;
  S.error.walk = '';
  const res = await fhir('GET', reference);
  W.busy = false;
  W.requests += 1;
  if (!res.ok) { S.error.walk = `${reference}: ${diagnostics(res)}`; renderAll(); return; }
  openStep(res.json, reference, res);
}

async function whoWrote(resource) {
  const W = S.walk;
  if (W.busy) return;
  W.busy = true;
  S.error.walk = '';
  const path = `Provenance?target=${idOf(resource)}`;
  const res = await fhir('GET', path);
  W.busy = false;
  W.requests += 1;
  const found = res.json?.entry?.[0]?.resource;
  if (!res.ok) { S.error.walk = diagnostics(res); renderAll(); return; }
  if (!found) { S.error.walk = `No Provenance points at this ${resource.resourceType}. Nothing in tonight's system wrote it. Follow one of its references instead.`; renderAll(); return; }
  openStep(found, path, res);
}

async function everything() {
  const W = S.walk;
  W.busy = true;
  renderWalk();
  const res = await fhir('GET', `Patient/${S.cast.patient.id}/$everything?_count=200`);
  W.busy = false;
  if (res.ok) {
    const counts = {};
    for (const entry of res.json.entry || []) counts[entry.resource.resourceType] = (counts[entry.resource.resourceType] || 0) + 1;
    W.everything = { counts, total: (res.json.entry || []).length, res };
  } else S.error.walk = diagnostics(res);
  return renderAll();
}

function hintFor(resource) {
  switch (resource.resourceType) {
    case 'Task': return 'A task. Who asked for it is in requester. What it is about is in focus. Follow focus.';
    case 'RiskAssessment': return "The judgement. basis is what it looked at, and one of those Observations is tonight's reading. It claims a performer. To prove who really wrote it, ask: who wrote this?";
    case 'Observation': return S.rounds.some((r) => r.obs?.id === resource.id)
      ? 'There it is. The raw number, the time it was measured and the device that measured it.'
      : "This is last night's baseline, not the reading that started it. Go back one step.";
    case 'Communication': return 'A message. sender is who sent it, inResponseTo is what it answered. Keep following.';
    case 'Provenance': return 'The paper trail. agent is who wrote, target is what they wrote, entity is what they were looking at.';
    case 'Device': return resource.id === S.cast.rules.id
      ? 'Not an AI at all. A set of rules a clinician signed off, with a version.'
      : resource.id === S.cast.ai.id
        ? (S.walk.foundJudge ? 'The judge. Not "the AI" in general: this model, this version. It can be audited, compared and switched off.' : 'The AI device. The record says it did this. Go back and prove it: open the verdict and ask who wrote it.')
        : 'The cuff on her arm. It measured. It did not judge.';
    case 'Condition': return 'Her history. Part of the evidence, not the trigger.';
    case 'Flag': return 'The warning on her chart. author is who raised it.';
    case 'Patient': return 'Margaret herself. Everything points at her. She points at nothing.';
    case 'Practitioner': return 'The doctor who was woken. The task points at her, not the other way round.';
    default: return '';
  }
}

function renderWalk() {
  if (!sceneReady()) return fill('walk-body', locked('Set the scene first.', '#scene', 'Go to set up'));
  const W = S.walk;
  const parts = [];
  parts.push(h('div', { class: 'goals' },
    h('div', { class: `goal ${W.foundReading ? 'hit' : ''}` }, 'Find the reading that started it'),
    h('div', { class: `goal ${W.foundJudge ? 'hit' : ''}` }, 'Follow the paper trail to who wrote it')));
  if (!W.started) {
    parts.push(h('div', { class: 'card stack' },
      h('p', {}, 'All you have is the patient. Start with the work that landed on a doctor.'),
      reqLine('GET', `Task?patient=Patient/${S.cast.patient.id}&_sort=-authored-on`),
      h('div', { class: 'row' }, h('button', { class: 'big', type: 'button', disabled: W.busy, onclick: startWalk }, "Get Margaret's tasks"))));
  } else {
    parts.push(h('div', { class: 'card stack' },
      reqLine('GET', W.firstPath), resultLine(W.firstRes, `${W.tasks.length} task${W.tasks.length === 1 ? '' : 's'}`),
      W.tasks.length
        ? [h('p', { class: 'muted' }, 'Pick one and ask why it exists.'), h('div', { class: 'tasks' }, W.tasks.map((task) => h('button', { class: 'task-btn', type: 'button', onclick: () => { W.trail = []; S.error.walk = ''; openStep(task, null, null); } },
          h('span', {}, task.code?.text), h('small', {}, task.priority))))]
        : h('p', { class: 'note' }, 'No tasks. Nobody was ever woken for Margaret, so there is nothing to explain. Send 182/110, save the verdict, then come back. ', h('a', { href: '#reading' }, 'Send a reading')),
      h('div', { class: 'row' }, h('button', { class: 'ghost small', type: 'button', disabled: W.busy, onclick: startWalk }, 'Search again'))));
  }
  const current = W.trail[W.trail.length - 1];
  if (current) {
    parts.push(h('div', { class: 'stack' },
      h('div', { class: 'trail' }, W.trail.map((step, index) => [index ? h('i', {}, '→') : null, h('span', { class: index === W.trail.length - 1 ? 'cur' : '' }, step.resource.resourceType)])),
      current.res ? h('div', { class: 'row' }, reqLine('GET', current.via), resultLine(current.res)) : null,
      h('p', {}, hintFor(current.resource)),
      jsonView(current.resource, { onRef: follow }),
      h('div', { class: 'row' },
        current.resource.resourceType === 'Provenance' ? null : h('button', { class: 'ghost', type: 'button', disabled: W.busy, onclick: () => whoWrote(current.resource) }, 'Who wrote this?'),
        W.trail.length > 1 ? h('button', { class: 'ghost', type: 'button', onclick: () => { W.trail.pop(); S.error.walk = ''; renderAll(); } }, 'Back one step') : null,
        h('span', { class: 'muted small' }, 'Every underlined reference is a link. Click one to follow it.'))));
  }
  parts.push(errorBox('walk'));
  if (W.foundReading && W.foundJudge) {
    parts.push(h('div', { class: 'good' }, `You answered the regulator in ${W.requests} requests, without opening a log file. A reading, a judgement with its evidence, and a receipt naming the software that wrote it.`));
    parts.push(h('div', { class: 'card stack' },
      h('p', {}, 'One more. Everything filed under Margaret, in a single request.'),
      reqLine('GET', `Patient/${S.cast.patient.id}/$everything`),
      W.everything
        ? [resultLine(W.everything.res, `${W.everything.total} resources about Margaret`), h('p', { class: 'muted' }, 'Look at what is not in the list: the paper trail and the two devices. They are not filed under the patient. That is why you had to walk.'), h('table', {}, h('tbody', {}, Object.entries(W.everything.counts).sort((a, b) => b[1] - a[1]).map(([type, count]) => h('tr', {}, h('td', {}, type), h('td', {}, count)))))]
        : h('div', { class: 'row' }, h('button', { type: 'button', disabled: W.busy, onclick: everything }, 'Get everything about Margaret'))));
  }
  return fill('walk-body', parts);
}

// ---------- limits ----------

function renderLimits() {
  const answered = Object.keys(S.sort).length;
  const right = story.SORT_GAME.filter((row, index) => S.sort[index] === row.home).length;
  fill('limits-body',
    h('div', { class: 'sort' }, story.SORT_GAME.map((row, index) => {
      const pick = S.sort[index];
      const state = pick ? (pick === row.home ? 'right' : 'wrong') : '';
      const choose = (home) => () => { S.sort[index] = home; renderLimits(); };
      return h('div', { class: `sort-row ${state}` },
        h('span', { class: 'item' }, row.item),
        pick
          ? h('span', { class: 'verdict-word' }, `Lives ${row.home === 'fhir' ? 'in FHIR' : 'next door'}`)
          : h('span', { class: 'row' },
            h('button', { class: 'ghost small', type: 'button', onclick: choose('fhir') }, 'In FHIR'),
            h('button', { class: 'ghost small', type: 'button', onclick: choose('next') }, 'Next door')),
        pick ? h('span', { class: 'why' }, `${pick === row.home ? 'Yes.' : `You said ${pick === 'fhir' ? 'in FHIR' : 'next door'}. Not quite.`} ${row.why}`) : null);
    })),
    answered === story.SORT_GAME.length
      ? h('p', { class: 'score' }, `${right} of ${story.SORT_GAME.length}. FHIR is the system of record. Your own database is the system of thought. An AI product needs both, and a clear line between them.`)
      : h('p', { class: 'muted', style: 'margin-top:14px' }, `${answered} of ${story.SORT_GAME.length} placed`));
}

// ---------- close ----------

async function cleanUp() {
  if (anyBusy()) return undefined;
  S.cleaning = true;
  renderClose();
  let failed = 0;
  for (const entry of [...S.created].reverse()) {
    const res = await fhir('DELETE', idOf(entry.resource));
    if (!res.ok && res.status !== 404 && res.status !== 410) failed += 1;
  }
  const kept = S.mode === 'live' ? { mode: 'live', base: S.base, token: S.token, transport: S.transport } : {};
  S = Object.assign(fresh(), kept, { sort: S.sort, briefSeen: S.briefSeen, cleaned: true });
  S.error.close = failed ? `${failed} resources could not be deleted. You can remove them in the Medplum app.` : '';
  return renderAll();
}

function renderClose() {
  const parts = [];
  if (S.created.length) {
    parts.push(h('div', { class: 'row' },
      h('button', { class: 'ghost danger', type: 'button', disabled: S.cleaning, onclick: cleanUp },
        S.cleaning ? 'Deleting' : S.mode === 'live' ? `Delete the ${S.created.length} resources this run created` : 'Start again with a new Margaret')));
  }
  if (S.cleaned && !S.created.length) parts.push(h('p', { class: 'good' }, 'All clean. ', h('a', { href: '#scene' }, 'Set a new scene')));
  parts.push(errorBox('close'));
  fill('close-body', parts);
}

// ---------- wiring ----------

function renderAll() {
  renderStatus();
  renderScene();
  renderReading();
  renderVerdict();
  renderReply();
  renderWalk();
  renderRecord();
  renderClose();
}

function watchSections() {
  const links = new Map([...$('nav').querySelectorAll('a')].map((link) => [link.hash.slice(1), link]));
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      for (const link of links.values()) link.classList.remove('here');
      links.get(entry.target.id)?.classList.add('here');
    }
  }, { rootMargin: '-30% 0px -60% 0px' });
  for (const id of links.keys()) if ($(id)) observer.observe($(id));
}

/** ?selftest drives the whole lab in practice mode and reports what held. */
async function selfTest() {
  const out = [];
  const check = (name, ok) => out.push(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  const tasks = () => S.created.filter((e) => e.resource.resourceType === 'Task').map((e) => e.resource);
  const has = (type) => S.created.some((e) => e.resource.resourceType === type);
  try {
    for (const button of $('sentence').querySelectorAll('button')) button.click();
    check('brief: six phrases, all translate', $('heard').querySelectorAll('.heard-card').length === 6);
    await startPractice();
    check('scene has 7 resources', S.created.length === 7 && sceneReady());
    S.reading = { systolic: 128, diastolic: 82 };
    await sendReading(); await askTheAi(); await saveVerdict();
    check('calm reading: routine, no task, no message', round().verdict.tier === 'routine' && tasks().length === 0 && !S.lastOutbound && round().done);
    S.reading = { systolic: 300, diastolic: 20 };
    await sendReading();
    check('impossible reading refused before any request', S.rounds.length === 1 && Boolean(S.error.reading));
    S.reading = { systolic: 164, diastolic: 98 };
    await sendReading(); await askTheAi(); await saveVerdict();
    check('raised reading: recheck, message, still no task', round().verdict.tier === 'recheck' && Boolean(S.lastOutbound) && tasks().length === 0);
    S.reading = { systolic: 182, diastolic: 110 };
    await sendReading(); await askTheAi(); await saveVerdict();
    check('crisis reading: escalate, one stat task owned by the doctor', round().verdict.tier === 'escalate' && tasks().length === 1 && tasks()[0].owner.reference === idOf(S.cast.doctor) && tasks()[0].priority === 'stat');
    // a server hiccup half way through a chain must not double anything on retry
    const real = S.transport;
    let failNext = 'Task';
    S.transport = (request) => (request.method === 'POST' && request.url.endsWith(`/${failNext}`) ? ((failNext = ''), Promise.resolve({ status: 500, json: { resourceType: 'OperationOutcome', issue: [{ diagnostics: 'boom' }] } })) : real(request));
    S.reading = { systolic: 190, diastolic: 112 };
    await sendReading(); await askTheAi(); await saveVerdict();
    const broke = Boolean(S.error.verdict) && !round().done && tasks().length === 1;
    await saveVerdict();
    check('failed step then retry: one verdict, one task, one message, no duplicates', broke && round().done && tasks().length === 2 && S.created.filter((e) => e.resource.resourceType === 'RiskAssessment').length === 4 && round().events.length === 3);
    failNext = 'Flag';
    S.replyText = 'my chest feels tight'; await sendReply();
    const stuck = Boolean(S.error.reply) && !S.replies[0].done;
    await sendReply(true);
    check('reply chain resumes without writing her message twice', stuck && S.replies.length === 1 && S.replies[0].done && S.created.filter((e) => e.label === 'Margaret replies').length === 1 && has('Flag'));
    S.transport = real;
    await cleanUp(); await startPractice();
    S.reading = { systolic: 182, diastolic: 110 };
    await sendReading(); await askTheAi(); await saveVerdict();
    S.replyText = REPLY_PRESETS[0].text; await sendReply();
    check('calm reply: approved template, no flag, no new task', S.replies[0].result.templateId === 'rest-and-recheck' && !has('Flag') && tasks().length === 1);
    S.replyText = REPLY_PRESETS[1].text; await sendReply();
    check('unwell reply: nurse task, urgent not stat', tasks().length === 2 && tasks()[1].priority === 'urgent');
    S.replyText = REPLY_PRESETS[2].text; await sendReply();
    check('chest pain: safety rule, flag, stat task requested by the rules device', S.replies[2].result.redFlag && has('Flag') && tasks()[2].requester.reference === idOf(S.cast.rules));
    await startWalk();
    check('walk: search finds three tasks, newest first', S.walk.tasks.length === 3 && S.walk.tasks[0].id === tasks()[2].id);
    const doctorTask = S.walk.tasks.find((t) => t.focus.reference.startsWith('RiskAssessment/'));
    openStep(doctorTask, null, null);
    await follow(doctorTask.focus.reference);
    const risk = S.walk.trail[1].resource;
    await follow(risk.basis[2].reference);
    check('walk: the baseline does not count as the reading', !S.walk.foundReading);
    S.walk.trail.pop();
    await follow(risk.basis[0].reference);
    check('walk: task to verdict to the reading', S.walk.foundReading && S.walk.trail[2].resource.component[0].valueQuantity.value === 182);
    S.walk.trail.pop();
    await follow(risk.performer.reference);
    check('walk: reaching the AI device without the paper trail does not count', !S.walk.foundJudge);
    S.walk.trail.pop();
    await whoWrote(risk);
    await follow(S.walk.trail[S.walk.trail.length - 1].resource.agent[0].who.reference);
    check('walk: provenance leads to the AI device', S.walk.foundJudge && $('walk-body').textContent.includes('You answered the regulator'));
    S.walk.trail = [];
    openStep(S.walk.tasks[0], null, null);
    await follow(S.walk.tasks[0].focus.reference);
    await whoWrote(S.walk.trail[1].resource);
    check('walk: asking who wrote a patient message is explained, not an error page', S.walk.trail.length === 2 && S.error.walk.startsWith('No Provenance'));
    await everything();
    check('everything returns the night', S.walk.everything.total >= 12 && S.walk.everything.counts.Task === 3);
    S.sort = Object.fromEntries(story.SORT_GAME.map((row, index) => [index, row.home])); renderLimits();
    check('sort game scores', $('limits-body').textContent.includes(`${story.SORT_GAME.length} of ${story.SORT_GAME.length}.`));
    const dashed = [...document.querySelectorAll('main p, main h1, main h2, main h3, main li > span, main strong, main button, main a')].filter((el) => /[—–]/.test(el.textContent));
    check('no dashes in prose', dashed.length === 0);
    check('record panel lists everything', $('record-list').children.length === S.created.length);
    const count = S.created.length;
    await cleanUp();
    check(`clean up removed all ${count} and reset`, S.created.length === 0 && S.mode === null && S.cleaned);
  } catch (err) {
    out.push(`FAIL threw: ${err.stack || err.message}`);
  }
  document.body.append(h('pre', { id: 'selftest' }, out.join('\n')));
  document.title = out.some((line) => line.startsWith('FAIL')) ? 'SELFTEST FAIL' : 'SELFTEST PASS';
}

renderBrief();
renderLimits();
renderAll();
watchSections();
if (aiBase && aiCode) checkCode(aiCode);
if (new URLSearchParams(location.search).has('selftest')) selfTest();

/** ?demo=verdict drives practice mode to a section, for rehearsing and for screenshots. */
async function demo(stage) {
  const order = ['brief', 'scene', 'reading', 'verdict', 'reply', 'walk', 'limits', 'close'];
  const upTo = (name) => order.indexOf(stage) >= order.indexOf(name);
  document.documentElement.style.scrollBehavior = 'auto';
  if (upTo('brief')) [...$('sentence').querySelectorAll('button')].slice(0, stage === 'brief' ? 4 : 6).forEach((button) => button.click());
  if (upTo('scene')) await startPractice();
  if (upTo('reading')) { S.reading = { systolic: 182, diastolic: 110 }; await sendReading(); }
  if (upTo('verdict')) { await askTheAi(); if (stage !== 'verdict') await saveVerdict(); }
  if (upTo('reply')) { S.replyText = REPLY_PRESETS[2].text; await sendReply(); }
  if (upTo('walk')) {
    await startWalk();
    const task = S.walk.tasks.find((t) => t.focus.reference.startsWith('RiskAssessment/'));
    openStep(task, null, null);
    await follow(task.focus.reference);
  }
  if (upTo('limits')) { [0, 1, 2].forEach((index) => { S.sort[index] = index === 1 ? 'fhir' : story.SORT_GAME[index].home; }); renderLimits(); }
  if (new URLSearchParams(location.search).has('only')) {
    for (const section of document.querySelectorAll('main section')) section.hidden = section.id !== stage;
    if (!document.querySelector(`.lab #${stage}`)) document.querySelector('.lab').hidden = true;
    return;
  }
  $(stage)?.scrollIntoView();
}
const demoStage = new URLSearchParams(location.search).get('demo');
if (demoStage) demo(demoStage);
