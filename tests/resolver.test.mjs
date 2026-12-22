// Runs the real backend with a pretend Jira, Confluence and AI. Run: npm test
// Needs Node 22.15 or newer; skipped on older versions.
import test from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const skip = !module.registerHooks;
const src = process.env.TC_SRC ? pathToFileURL(`${process.env.TC_SRC}/`) : new URL('../src/', import.meta.url);
const stub = {
  '@forge/resolver': 'export default class { d={}; define(n,f){this.d[n]=f;} getDefinitions(){return this.d;} }',
  '@forge/api': 'export const route=(s,...v)=>s.reduce((a,x,i)=>a+x+(i<v.length?encodeURIComponent(v[i]):""),""); const r=(...a)=>globalThis.net(...a); export default { asUser:()=>({requestJira:r,requestConfluence:r}) };',
  '@forge/llm': 'export const chat=(p)=>globalThis.ai(p);',
};
let h;
if (!skip) {
  module.registerHooks({
    resolve(s, c, next) {
      if (stub[s]) return { url: `data:text/javascript,${encodeURIComponent(stub[s])}`, shortCircuit: true };
      if (s.startsWith('.') && c.parentURL) {
        const u = new URL(s, c.parentURL);
        if (!existsSync(fileURLToPath(u)) && existsSync(`${fileURLToPath(u)}.js`)) return next(`${u.href}.js`, c);
      }
      return next(s, c);
    },
  });
  h = (await import(new URL('resolvers/index.js', src).href)).handler;
}
console.error = () => {}; console.log = () => {};

const doc = (...t) => ({ type: 'doc', version: 1, content: t.map((x) => ({ type: 'paragraph', content: [{ type: 'text', text: x }] })) });
const issue = (key, summary, text, more = {}) => ({ key, fields: { summary, description: doc(text), status: { name: 'To Do', statusCategory: { key: 'new' } }, ...more } });
const context = { accountId: 'me', extension: { issue: { key: 'AB-9' }, project: { key: 'AB' } } };
const res = (status, body) => ({ ok: status < 300, status, json: async () => structuredClone(body), text: async () => '' });

function world() {
  const w = {
    issues: { 'AB-9': issue('AB-9', 'Refund', 'Staff can refund a payment within 90 days.') },
    pages: { 7: { title: 'Policy', status: 'current', body: { storage: { value: '<p>Refunds are allowed within 30 days of payment.</p>' } } } },
    state: null, fail: () => null, writes: 0,
  };
  globalThis.net = async (url, o = {}) => {
    const forced = w.fail(url, o.method || 'GET'); if (forced) return res(forced, {});
    let m;
    if (url.includes('/properties/ticket-check-sources')) return res(200, { value: { pages: [{ id: '7', title: 'Policy' }], sameEpic: true } });
    if (url.includes('/properties/ticket-check')) {
      if (o.method === 'PUT') { w.state = JSON.parse(o.body); return res(200, {}); }
      return w.state ? res(200, { value: w.state }) : res(404, {});
    }
    if ((m = url.match(/pages\/(\d+)/))) return w.pages[m[1]] ? res(200, w.pages[m[1]]) : res(404, {});
    if ((m = url.match(/issue\/([\w-]+)/))) {
      if (!w.issues[m[1]]) return res(404, {});
      if (o.method === 'PUT') { w.writes++; w.issues[m[1]].fields.description = JSON.parse(o.body).fields.description; return res(204, {}); }
      return res(200, w.issues[m[1]]);
    }
    return res(200, { issues: [] });
  };
  return w;
}
const reply = (x) => ({ choices: [{ finish_reason: 'stop', message: { content: typeof x === 'string' ? x : JSON.stringify(x) } }] });
const finding = { tag: 'contradicts', ticket_quote: 'within 90 days', source_id: 'S1', source_quote: 'allowed within 30 days of payment', source_is_current: true, answered_by: null, if_guessed: 'late refunds', severity: 'blocking', text: 'Ticket says 90 days, policy 30', question: 'Which window applies?', options: ['30', '90'], source: 'Policy' };
const answer = { findingId: 'a1', text: 'Fee undecided', question: 'Who pays the fee?', answer: 'Customer', source: 'this ticket' };
const T = (name, fn) => test(name, { skip }, fn);

T('a check finds, saves and names the source', async () => {
  const w = world(); globalThis.ai = async () => reply({ findings: [finding] });
  const r = await h.checkTicket({ context });
  assert.equal(r.check.findings[0].source, 'Policy');
  assert.equal(w.state.check.findings.length, 1);
  assert.equal(JSON.stringify(w.state).includes('allowed within 30 days'), false, 'source quotes are not stored');
});
T('an AI reply without JSON is an error, not a clean ticket', async () => {
  const w = world(); globalThis.ai = async () => reply('I cannot help with that.');
  const r = await h.checkTicket({ context });
  assert.ok(r.error); assert.equal(w.state, null);
});
T('one broken reply is retried once', async () => {
  world(); let c = 0; globalThis.ai = async () => (++c === 1 ? reply('oops') : reply({ findings: [] }));
  const r = await h.checkTicket({ context });
  assert.equal(c, 2); assert.deepEqual(r.check.findings, []);
});
T('saved answers survive when they cannot be read', async () => {
  const w = world(); w.state = { check: null, answers: [answer] };
  globalThis.ai = async () => reply({ findings: [] });
  w.fail = (u, m) => (u.includes('/properties/ticket-check') && !u.includes('sources') && m === 'GET' ? 500 : null);
  await h.checkTicket({ context });
  assert.equal(w.state.answers.length, 1);
});
T('an answer saved while the AI is working is kept', async () => {
  const w = world(); w.state = { check: null, answers: [] };
  globalThis.ai = async () => { w.state.answers.push(answer); return reply({ findings: [] }); };
  await h.checkTicket({ context });
  assert.equal(w.state.answers.length, 1);
});
T('a source that cannot be read is reported', async () => {
  const w = world(); w.pages = {}; globalThis.ai = async () => reply({ findings: [] });
  assert.deepEqual((await h.checkTicket({ context })).check.failed, ['Policy']);
});
T('a serious finding listed last is still shown', async () => {
  world(); const topics = ['colour', 'icon', 'footer', 'header', 'banner', 'tooltip', 'spinner'];
  const minor = topics.map((t) => ({ ...finding, tag: 'unclear', source_id: 'T', severity: 'review', text: `${t} undecided`, question: `Where is ${t}?` }));
  globalThis.ai = async () => reply({ findings: [...minor, finding] });
  const r = await h.checkTicket({ context });
  assert.ok(r.check.findings.some((f) => f.severity === 'blocking'));
});
T('adding decisions again after a failed save writes no duplicates', async () => {
  const w = world(); w.state = { check: null, answers: [answer] };
  const payload = { items: [{ findingId: 'a1', text: 'Fee: customer pays.' }] };
  w.fail = (u, m) => (u.includes('/properties/') && m === 'PUT' ? 500 : null);
  assert.ok((await h.addDecisions({ payload, context })).error);
  w.fail = () => null;
  await h.addDecisions({ payload, context });
  await h.addDecisions({ payload, context });
  assert.equal(JSON.stringify(w.issues['AB-9']).split('Fee: customer pays.').length - 1, 1);
  await h.undoDecisions({ context });
  assert.equal(JSON.stringify(w.issues['AB-9']).includes('Fee: customer pays.'), false);
});
T('an edited ticket is marked, our own Decisions block is not', async () => {
  const w = world(); globalThis.ai = async () => reply({ findings: [finding] });
  const r = await h.checkTicket({ context });
  await h.saveAnswer({ payload: { findingId: r.check.findings[0].id, answer: '30 days' }, context });
  await h.addDecisions({ payload: { items: [{ findingId: r.check.findings[0].id, text: 'Window: 30 days.' }] }, context });
  assert.equal((await h.getState({ context })).stale, false);
  w.issues['AB-9'].fields.description.content[0].content[0].text = 'Staff can refund a payment within 60 days.';
  assert.equal((await h.getState({ context })).stale, true);
});
