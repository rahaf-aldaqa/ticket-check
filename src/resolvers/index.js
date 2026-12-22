import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { chat } from '@forge/llm';
import { adfToText } from '../frontend/vagueWords';
import { SYSTEM_PROMPT, buildSources, buildUserPrompt, parseReply, reviewFindings, pageToText, fingerprint } from './analysis';

/*
 * Ticket Check — backend (Stage 1).
 *
 * What lives here:
 *   - getState      : loads the last check and the saved answers for this ticket.
 *   - checkTicket   : reads the ticket + its context, asks the AI for findings, saves the result.
 *   - saveAnswer    : saves the ticket writer's answer to one finding.
 *   - removeAnswer  : takes an answer back (the finding becomes open again).
 *
 * Where data is kept:
 *   Everything is stored on the ticket itself, as a Jira "issue property" called `ticket-check`.
 *   An issue property is invisible in the ticket UI; it is just app data attached to the issue.
 *   That means: no extra database, and the data is deleted when the ticket is deleted.
 *
 * Rules the tool follows (product decisions, see decisions-log.md):
 *   - It never edits the ticket text in this stage. It only points things out.
 *   - Each finding is said once: one statement, one question, where it came from.
 *   - Requests to Jira run AS THE USER, so a check only reads what that person can open.
 *   - What the AI may report, and the checks each finding must pass, are in analysis.js.
 */

const resolver = new Resolver();

const PROPERTY_KEY = 'ticket-check';
const MAX_LINKED = 5;            // keep cost and prompt size small
const MAX_CHARS_PER_SOURCE = 6000;
const MAX_CHARS_TICKET = 12000;  // the ticket being checked
const MODEL = 'claude-sonnet-5-5';

// Forge stops a function after 25 seconds. We stop a little earlier, so the user gets a clear message.
const TIME_LIMIT_MS = 22500;
const RETRY_NEEDS_MS = 11000;    // retry a broken AI reply only if this much time is left

// ---------- Small helpers ----------

// The parts of a Jira issue the check needs.
const toIssue = (data, maxChars) => {
  const full = adfToText(data.fields?.description);
  return {
    key: data.key,
    summary: data.fields?.summary || '',
    status: data.fields?.status?.name || '',
    statusCategory: data.fields?.status?.statusCategory?.key || '',
    resolution: data.fields?.resolution?.name || '',
    description: full.slice(0, maxChars),
    cut: full.length > maxChars,
    fields: data.fields,
  };
};

// Read one issue as the current user. Returns null if it can't be read (no permission, deleted).
async function readIssue(key, extraFields = '', maxChars = MAX_CHARS_PER_SOURCE) {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${key}?fields=summary,description,status,resolution${extraFields}`);
  if (!res.ok) return null;
  return toIssue(await res.json(), maxChars);
}

// Run a read and turn any failure into null, so one bad source never stops the check.
const orNull = (promise, what) => promise.catch((e) => { console.error('could not read', what, e?.message); return null; });

// Ask the AI, but never wait longer than `ms`.
class TimeoutError extends Error {}
async function ask(system, user, maxTokens, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new TimeoutError('AI took too long')), Math.max(ms, 0)); });
  try {
    return await Promise.race([
      chat({ model: MODEL, max_completion_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Changes when the ticket's title or text changes. Our own Decisions block doesn't count.
function ticketFingerprint(summary, doc) {
  const at = doc ? findDecisionsBlock(doc) : -1;
  const own = at >= 0 ? { ...doc, content: doc.content.filter((_, i) => i !== at && i !== at + 1) } : doc;
  return fingerprint(`${summary}\n${adfToText(own)}`);
}

// Load the saved state from the issue property. Returns an empty state if nothing was saved yet.
async function loadState(issueKey) {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROPERTY_KEY}`);
  if (res.status === 404) return { check: null, answers: [], lastAdded: null };
  if (!res.ok) throw new Error(`Could not load saved data (${res.status})`);
  const data = await res.json();
  return { check: data.value?.check || null, answers: data.value?.answers || [], lastAdded: data.value?.lastAdded || null };
}

// Save the whole state back to the issue property.
async function saveState(issueKey, state) {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROPERTY_KEY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    });
  if (!res.ok) throw new Error(`Could not save (${res.status})`);
}

// A short random id so the panel can refer to one finding.
const newId = () => Math.random().toString(36).slice(2, 10);

// ---------- Sources (Stage 3) ----------
// Set once per Jira project and stored as a project property, so every ticket in the project uses them.
//   pages    : Confluence pages to read (BRD, user guides, system docs)
//   sameEpic : also read the other tickets in the same epic (finds "already built" and "overlaps")
const SOURCES_KEY = 'ticket-check-sources';
const MAX_PAGES = 4;
const MAX_CHARS_PER_PAGE = 12000;
const MAX_EPIC_TICKETS = 8;
const DEFAULT_SOURCES = { pages: [], sameEpic: true };

async function loadSources(projectKey) {
  if (!projectKey) return DEFAULT_SOURCES;
  const res = await api.asUser().requestJira(route`/rest/api/3/project/${projectKey}/properties/${SOURCES_KEY}`);
  if (res.status === 404) return DEFAULT_SOURCES; // not set yet
  if (!res.ok) throw new Error(`Could not load the sources (${res.status})`);
  const data = await res.json();
  return { ...DEFAULT_SOURCES, ...(data.value || {}) };
}

// A Confluence page link looks like .../wiki/spaces/ABC/pages/123456/Title (or ...?pageId=123456).
const pageIdFromUrl = (url) => {
  const m = String(url || '').match(/\/pages\/(\d+)/) || String(url || '').match(/[?&]pageId=(\d+)/);
  return m ? m[1] : (/^\d+$/.test(String(url || '').trim()) ? String(url).trim() : null);
};

// Why Confluence said no, in words the person can act on.
const pageError = (status) => {
  if (status === 404) return 'Could not find that page. Check the link and that you can open it in Confluence.';
  if (status === 401 || status === 403) return `Ticket Check isn't connected to Confluence on this site, or you can't open this page (${status}). Ask a site admin to connect the app to Confluence.`;
  return `Confluence could not open that page right now (${status}). Try again.`;
};

// Read one Confluence page as plain text (as the user, so only pages they can see).
// Returns null if it can't be read; `onError` gets the HTTP status.
async function readPage(id, onError) {
  const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${id}?body-format=storage`);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    console.error('Confluence page read failed', id, res.status, detail.slice(0, 300));
    if (onError) onError(res.status);
    return null;
  }
  const data = await res.json();
  const text = pageToText(data.body?.storage?.value);
  return { id: String(id), title: data.title || `Page ${id}`, status: data.status || 'current', text: text.slice(0, MAX_CHARS_PER_PAGE), cut: text.length > MAX_CHARS_PER_PAGE };
}

// The other tickets in the same epic (newest first). Returns null if the search failed.
async function readEpicTickets(parentKey, issueKey) {
  if (!parentKey) return [];
  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql: `parent = "${parentKey}" AND key != "${issueKey}" ORDER BY updated DESC`,
      maxResults: MAX_EPIC_TICKETS,
      fields: ['summary', 'status', 'resolution', 'description'],
    }),
  });
  if (!res.ok) return null;
  const data = await res.json();
  return (data.issues || []).map((i) => toIssue(i, 2500));
}

// ---------- Resolvers ----------

// Load what was saved for this ticket (last check + answers).
resolver.define('getState', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) return { error: 'No ticket found in this view.' };
  try {
    const [state, ticket] = await Promise.all([loadState(issueKey), orNull(readIssue(issueKey), 'ticket')]);
    // The ticket was edited after the last check: say so, so nobody trusts old results.
    const stale = !!(ticket && state.check?.fingerprint && state.check.fingerprint !== ticketFingerprint(ticket.summary, ticket.fields?.description));
    return { ...state, stale };
  } catch (e) {
    console.error('getState failed', e);
    return { error: 'Could not load Ticket Check data for this ticket.' };
  }
});

// Run a new check on this ticket.
resolver.define('checkTicket', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) return { error: 'No ticket found in this view.' };

  const startedAt = Date.now();
  const timeLeft = () => TIME_LIMIT_MS - (Date.now() - startedAt);

  // 1) The ticket, what was saved before, and the project's sources.
  // If the saved answers can't be read we stop: going on would overwrite them.
  let ticket; let state; let config;
  const failed = []; // sources we could not read
  const limits = []; // sources we read only partly
  try {
    [ticket, state, config] = await Promise.all([
      readIssue(issueKey, ',parent,issuelinks', MAX_CHARS_TICKET),
      loadState(issueKey),
      orNull(loadSources(context?.extension?.project?.key), 'project sources'),
    ]);
  } catch (e) {
    console.error('checkTicket could not start', e);
    return { error: 'Could not read this ticket and its saved answers. Nothing was changed. Try again.' };
  }
  if (!ticket) return { error: 'Could not read this ticket.' };
  if (!ticket.description.trim()) return { empty: true };
  if (!config) { failed.push('the project\'s source list'); config = { pages: [], sameEpic: true }; }
  if (ticket.cut) limits.push('this ticket');

  // 2) Read all context at the same time (Forge gives us only 25 seconds in total).
  const parentKey = ticket.fields?.parent?.key;
  const seen = new Set([issueKey, parentKey]);
  const links = [];
  for (const link of ticket.fields?.issuelinks || []) {
    const other = link.outwardIssue || link.inwardIssue;
    if (!other?.key || seen.has(other.key)) continue; // each ticket once
    seen.add(other.key);
    links.push({ key: other.key, relation: (link.outwardIssue ? link.type?.outward : link.type?.inward) || 'linked' });
  }
  if (links.length > MAX_LINKED) limits.push(`linked tickets (first ${MAX_LINKED} of ${links.length})`);
  const usedLinks = links.slice(0, MAX_LINKED);
  const chosenPages = (config.pages || []).slice(0, MAX_PAGES);

  const [parent, linked, pagesRead, epicRead] = await Promise.all([
    parentKey ? orNull(readIssue(parentKey), parentKey) : null,
    Promise.all(usedLinks.map((l) => orNull(readIssue(l.key), l.key))),
    Promise.all(chosenPages.map((p) => orNull(readPage(p.id), `page ${p.id}`))),
    config.sameEpic ? orNull(readEpicTickets(parentKey, issueKey), 'epic tickets') : [],
  ]);

  const contextIssues = [];
  if (parent) contextIssues.push({ ...parent, relation: 'parent' });
  else if (parentKey) failed.push(parentKey);
  linked.forEach((issue, i) => (issue ? contextIssues.push({ ...issue, relation: usedLinks[i].relation }) : failed.push(usedLinks[i].key)));
  const pages = pagesRead.filter(Boolean);
  pagesRead.forEach((page, i) => { if (!page) failed.push(chosenPages[i].title || 'a page'); });
  if (!epicRead) failed.push('other tickets in the epic');
  const epicTickets = (epicRead || []).filter((t) => !contextIssues.some((c) => c.key === t.key));
  for (const et of epicTickets) contextIssues.push({ ...et, relation: 'same epic' });
  for (const s of [...contextIssues, ...pages]) if (s.cut) limits.push(s.key || s.title);

  // 3) Ask the AI, then verify every finding against what we really read (see analysis.js).
  const sources = buildSources(contextIssues, pages);
  const userPrompt = buildUserPrompt(ticket, sources, state.answers);
  let result = null;
  for (let attempt = 1; !result; attempt++) {
    try {
      const reply = parseReply(await ask(SYSTEM_PROMPT, userPrompt, 3000, timeLeft()));
      result = reviewFindings({ raw: reply.findings, more: reply.more, ticket, sources, answers: state.answers, previous: state.check?.findings || [], newId });
    } catch (e) {
      console.error('AI check failed', attempt, e?.context?.responseText || e?.message || e);
      if (e instanceof TimeoutError) return { error: 'The AI check took too long. Your earlier results are unchanged. Try again.' };
      if (attempt >= 2 || timeLeft() < RETRY_NEEDS_MS) return { error: 'The AI check failed. Your earlier results are unchanged. Try again in a moment.' };
    }
  }
  console.log('check done', JSON.stringify({ ms: Date.now() - startedAt, sources: sources.length, shown: result.findings.length, dropped: result.dropped }));

  // 4) Save the new check. Answers are loaded again, because someone may have answered while the AI was working.
  const check = {
    at: new Date().toISOString(),
    findings: result.findings,
    more: result.more,             // there are more findings than we show
    unverified: result.unverified, // left out, because the quote was not in the source
    failed,
    limits,
    fingerprint: ticketFingerprint(ticket.summary, ticket.fields?.description),
    sources: {
      ticket: ticket.key,
      parent: parent ? parentKey : null,
      linked: contextIssues.filter((c) => c.relation !== 'parent' && c.relation !== 'same epic').map((c) => c.key),
      epic: epicTickets.map((e) => e.key),
      pages: pages.map((p) => p.title),
    },
  };
  // A new check closes the Undo window for the last add (the lines stay in the description).
  const withCheck = (st) => ({ ...st, check, lastAdded: null });
  try {
    const next = withCheck(await loadState(issueKey));
    await saveState(issueKey, next);
    return { ...next, stale: false };
  } catch (e) {
    console.error('saveState failed', e);
    // Still show the result, even if saving failed.
    return { ...withCheck(state), stale: false, warning: 'The check worked, but it could not be saved on the ticket.' };
  }
});

// Save an answer to one finding. The finding leaves the open list and joins the answers.
resolver.define('saveAnswer', async ({ payload, context }) => {
  const issueKey = context?.extension?.issue?.key;
  const { findingId, answer } = payload || {};
  if (!issueKey || !findingId || !String(answer || '').trim()) return { error: 'Nothing to save.' };
  try {
    const state = await loadState(issueKey);
    const finding = state.check?.findings?.find((f) => f.id === findingId);
    if (!finding) return { error: 'This finding no longer exists. Run the check again.' };
    const answers = state.answers.filter((a) => a.findingId !== findingId);
    answers.push({
      findingId,
      tag: finding.tag,
      text: finding.text,
      question: finding.question,
      source: finding.source,
      severity: finding.severity,
      options: finding.options || [],
      answer: String(answer).trim().slice(0, 500),
      by: context?.accountId || null,
      at: new Date().toISOString(),
    });
    const next = { ...state, answers };
    await saveState(issueKey, next);
    return next;
  } catch (e) {
    console.error('saveAnswer failed', e);
    return { error: 'Could not save the answer.' };
  }
});

// Take an answer back: the finding becomes open again (if it is still in the last check).
resolver.define('removeAnswer', async ({ payload, context }) => {
  const issueKey = context?.extension?.issue?.key;
  const { findingId } = payload || {};
  if (!issueKey || !findingId) return { error: 'Nothing to remove.' };
  try {
    const state = await loadState(issueKey);
    const answer = state.answers.find((a) => a.findingId === findingId);
    const answers = state.answers.filter((a) => a.findingId !== findingId);
    // If the answer came from an older check, its finding is no longer in the list:
    // put it back, so "Change" reopens the question instead of losing it.
    let check = state.check;
    if (answer && check && !check.findings.some((f) => f.id === findingId)) {
      check = {
        ...check,
        findings: [...check.findings, {
          id: findingId,
          tag: answer.tag || 'unclear',
          severity: answer.severity || 'blocking',
          text: answer.text,
          question: answer.question,
          options: answer.options || [],
          source: answer.source || 'this ticket',
        }].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'blocking' ? -1 : 1)),
      };
    }
    const next = { ...state, check, answers };
    await saveState(issueKey, next);
    return next;
  } catch (e) {
    console.error('removeAnswer failed', e);
    return { error: 'Could not change the answer.' };
  }
});


// ----- Sources window -----

// Load the project's sources for the Edit sources window.
resolver.define('getSources', async ({ context }) => {
  try {
    return { sources: await loadSources(context?.extension?.project?.key) };
  } catch (e) {
    console.error('getSources failed', e);
    return { error: 'Could not load the sources.' };
  }
});

// Check a pasted Confluence link and return the page's id and title.
resolver.define('resolvePage', async ({ payload }) => {
  const id = pageIdFromUrl(payload?.url);
  if (!id) return { error: 'That doesn\'t look like a Confluence page link.' };
  try {
    let status = 0;
    const page = await readPage(id, (code) => { status = code; });
    if (!page) return { error: pageError(status) };
    return { page: { id: page.id, title: page.title } };
  } catch (e) {
    // Let Forge show its own "Allow access" prompt instead of hiding it behind our message.
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e;
    console.error('resolvePage failed', e);
    return { error: 'Could not open that page.' };
  }
});

// Save the project's sources (needs permission to administer the project).
resolver.define('saveSources', async ({ payload, context }) => {
  const projectKey = context?.extension?.project?.key;
  if (!projectKey) return { error: 'No project found.' };
  const sources = {
    pages: (payload?.pages || []).filter((p) => p?.id).slice(0, MAX_PAGES).map((p) => ({ id: String(p.id), title: String(p.title || '') })),
    sameEpic: payload?.sameEpic !== false,
  };
  const res = await api.asUser().requestJira(route`/rest/api/3/project/${projectKey}/properties/${SOURCES_KEY}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sources),
  });
  if (!res.ok) {
    console.error('saveSources failed', res.status, await res.text());
    return { error: res.status === 403 ? 'Only project admins can change the sources.' : 'Could not save the sources.' };
  }
  return { sources };
});

// =====================================================================
// Stage 2: Decisions
// Answers become one line each, added under a "Decisions" heading at the
// END of the description. Nothing else in the description is touched.
// =====================================================================

const DECISIONS_HEADING = 'Decisions';

// Turn ADF text nodes of one node into plain text (used to find our lines again).
const nodeText = (n) => (n?.type === 'text' ? n.text || '' : (n?.content || []).map(nodeText).join(''));

// Write each answer as one clear decision line. The AI only rephrases; it never adds facts.
const DECISION_PROMPT = `You turn answered questions about a Jira ticket into decision lines.
For each item write ONE line: "Topic: decision." Max 25 words. Use only the question and the answer.
Never add facts, numbers or names that are not in them. Plain words, no filler.
Reply with ONLY this JSON: {"decisions":[{"id":"...","text":"..."}]}`;

// A simple line used when the AI is not available.
const fallbackLine = (a) => `${a.question.replace(/\?\s*$/, '')}: ${a.answer.replace(/\.?\s*$/, '.')}`;

// Suggest the wording for every answer that is not in the description yet.
resolver.define('suggestDecisions', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) return { error: 'No ticket found in this view.' };
  let state;
  try {
    state = await loadState(issueKey);
  } catch (e) {
    console.error('suggestDecisions failed', e);
    return { error: 'Could not load the saved answers.' };
  }
  const pending = state.answers.filter((a) => !a.added);
  if (!pending.length) return { suggestions: [] };

  let lines = {};
  try {
    const items = pending.map((a) => ({ id: a.findingId, question: a.question, answer: a.answer }));
    const response = await ask(DECISION_PROMPT, JSON.stringify(items), 800, 18000);
    let content = response?.choices?.[0]?.message?.content;
    if (Array.isArray(content)) content = content.map((p) => p.text || '').join('');
    const match = String(content || '').match(/\{[\s\S]*\}/);
    const parsed = match ? JSON.parse(match[0]) : { decisions: [] };
    for (const d of parsed.decisions || []) if (d?.id && d?.text) lines[d.id] = String(d.text).slice(0, 300);
  } catch (e) {
    console.error('suggestDecisions AI failed, using plain lines', e?.context?.responseText || e);
  }
  return {
    suggestions: pending.map((a) => ({
      findingId: a.findingId,
      question: a.question,
      answer: a.answer,
      text: lines[a.findingId] || fallbackLine(a),
    })),
  };
});

// Read the description (ADF) of the ticket.
async function readDescription(issueKey) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=description`);
  if (!res.ok) throw new Error(`Could not read the description (${res.status})`);
  const data = await res.json();
  return data.fields?.description || { type: 'doc', version: 1, content: [] };
}

// Write the description (ADF) back.
async function writeDescription(issueKey, doc) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { description: doc } }),
  });
  if (!res.ok) throw new Error(`Could not update the description (${res.status}): ${await res.text()}`);
}

// Find our Decisions block: a heading "Decisions" directly followed by a bullet list.
function findDecisionsBlock(doc) {
  const c = doc.content || [];
  for (let i = 0; i < c.length - 1; i++) {
    if (c[i].type === 'heading' && nodeText(c[i]).trim() === DECISIONS_HEADING && c[i + 1].type === 'bulletList') return i;
  }
  return -1;
}

// Is this bullet the line we wrote? (our lines are "decision — @name · date")
const isDecisionLine = (bullet, decision) => bullet === decision || bullet.startsWith(`${decision} — `);

// Add the reviewed lines to the end of the description.
resolver.define('addDecisions', async ({ payload, context }) => {
  const issueKey = context?.extension?.issue?.key;
  const sent = (payload?.items || []).filter((i) => i?.findingId && String(i.text || '').trim());
  if (!issueKey || !sent.length) return { error: 'Nothing to add.' };
  let written = false;
  try {
    const state = await loadState(issueKey);
    // Only saved answers that are not in the ticket yet. A second click adds nothing.
    const items = sent.filter((i) => state.answers.some((a) => a.findingId === i.findingId && !a.added));
    if (!items.length) return state;
    const doc = await readDescription(issueKey);
    doc.content = doc.content || [];

    // If an earlier try wrote the lines but failed right after, don't write them twice.
    const at = findDecisionsBlock(doc);
    const existing = at >= 0 ? doc.content[at + 1].content.map((li) => nodeText(li).trim()) : [];
    const missing = items.filter((i) => !existing.some((t) => isDecisionLine(t, String(i.text).trim())));

    // One bullet per decision: the decision, then who decided and when.
    const date = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const bullets = missing.map((i) => ({
      type: 'listItem',
      content: [{
        type: 'paragraph',
        content: [
          { type: 'text', text: String(i.text).trim() },
          // Signature: " — @Name · Dec 13, 2026" (no brackets, so nothing dangles when the line wraps)
          { type: 'text', text: ' — ' },
          ...(context?.accountId ? [{ type: 'mention', attrs: { id: context.accountId } }] : []),
          { type: 'text', text: ` · ${date}`, marks: [{ type: 'em' }] },
        ],
      }],
    }));

    // Add to our existing block, or create it at the very end.
    if (at >= 0) doc.content[at + 1].content.push(...bullets);
    else doc.content.push(
      { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: DECISIONS_HEADING }] },
      { type: 'bulletList', content: bullets },
    );
    if (bullets.length) await writeDescription(issueKey, doc);
    written = true;

    // Remember what was added, so it can be undone.
    const texts = Object.fromEntries(items.map((i) => [i.findingId, String(i.text).trim()]));
    const answers = state.answers.map((a) => (texts[a.findingId] ? { ...a, added: true, decision: texts[a.findingId] } : a));
    const next = { ...state, answers, lastAdded: { at: new Date().toISOString(), items: Object.entries(texts).map(([findingId, text]) => ({ findingId, text })) } };
    await saveState(issueKey, next);
    return next;
  } catch (e) {
    console.error('addDecisions failed', e);
    return { error: written
      ? 'The decisions are in the description, but Ticket Check could not save that. Click Add again: nothing will be added twice.'
      : 'Could not add the decisions to the description.' };
  }
});

// Undo the last add: remove exactly those lines (and the heading, if the list is then empty).
resolver.define('undoDecisions', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) return { error: 'No ticket found in this view.' };
  try {
    const state = await loadState(issueKey);
    const last = state.lastAdded;
    if (!last?.items?.length) return { error: 'Nothing to undo.' };
    const doc = await readDescription(issueKey);
    const at = findDecisionsBlock(doc);
    if (at >= 0) {
      const list = doc.content[at + 1];
      const remove = new Set(last.items.map((i) => i.text));
      list.content = list.content.filter((li) => {
        const txt = nodeText(li).trim();
        return ![...remove].some((r) => isDecisionLine(txt, r));
      });
      if (!list.content.length) doc.content.splice(at, 2);
      await writeDescription(issueKey, doc);
    }
    const ids = new Set(last.items.map((i) => i.findingId));
    const answers = state.answers.map((a) => (ids.has(a.findingId) ? { ...a, added: false, decision: undefined } : a));
    const next = { ...state, answers, lastAdded: null };
    await saveState(issueKey, next);
    return next;
  } catch (e) {
    console.error('undoDecisions failed', e);
    return { error: 'Could not undo. You can remove the lines from the description by hand.' };
  }
});

// =====================================================================
// Stage 4: Mention a teammate
// Posts a normal Jira comment that @mentions one person (Jira notifies them).
// The finding is marked "Waiting". The reply stays in the comments; the
// ticket writer answers the finding themselves (no auto-suggest, by decision).
// =====================================================================
resolver.define('mentionTeammate', async ({ payload, context }) => {
  const issueKey = context?.extension?.issue?.key;
  const { findingId, accountId, message } = payload || {};
  const text = String(message || '').trim();
  if (!issueKey || !findingId || !accountId || !text) return { error: 'Pick a person and write a message.' };
  try {
    const state = await loadState(issueKey);
    if (!state.check?.findings?.some((f) => f.id === findingId)) return { error: 'This finding no longer exists. Run the check again.' };
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: {
          type: 'doc', version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: accountId } }, { type: 'text', text: ` ${text.slice(0, 1000)}` }] }],
        },
      }),
    });
    if (!res.ok) {
      console.error('comment failed', res.status, await res.text());
      return { error: 'Could not post the comment.' };
    }
    const comment = await res.json();
    const findings = state.check.findings.map((f) => (f.id === findingId ? { ...f, asked: { accountId, at: new Date().toISOString(), commentId: comment.id } } : f));
    const next = { ...state, check: { ...state.check, findings } };
    await saveState(issueKey, next);
    return next;
  } catch (e) {
    console.error('mentionTeammate failed', e);
    return { error: 'Could not post the comment.' };
  }
});

export const handler = resolver.getDefinitions();
