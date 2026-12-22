// Vague words that hide decisions nobody made.
// Each entry: the words to spot, why they're risky, and the question a PO should ask.
export const VAGUE_RULES = [
  { words: ['every', 'all', 'always', 'never', 'any'], why: 'Sounds complete, but hides exceptions.', ask: 'Are there any exceptions (refunds, cancelled orders, test accounts, specific channels)?' },
  { words: ['fast', 'quickly', 'quick', 'real-time', 'real time', 'instantly', 'immediately', 'soon'], why: 'No measurable target.', ask: 'What is the exact time limit (for example, within 2 seconds or within 5 minutes)?' },
  { words: ['easy', 'simple', 'user-friendly', 'intuitive', 'seamless', 'smooth'], why: 'A feeling, not a requirement. Dev and QA cannot test it.', ask: 'What exactly should the user be able to do, in how many steps?' },
  { words: ['support', 'handle', 'manage', 'process'], why: 'Covers many different actions.', ask: 'Which actions exactly: create, view, edit, delete, export, approve?' },
  { words: ['notify', 'notified', 'notifies', 'notification', 'alert', 'inform'], why: 'Channel, timing and recipient are missing.', ask: 'Who gets notified, through which channel (email, SMS, push, in-app), and when?' },
  { words: ['should', 'might', 'maybe', 'may', 'could', 'probably', 'possibly', 'ideally', 'if possible', 'preferably'], why: 'Hedged wording: is it required or optional?', ask: 'Is this a must-have for this ticket, or optional / later?' },
  { words: ['some', 'many', 'few', 'several', 'various', 'multiple'], why: 'No number.', ask: 'How many exactly, or what is the maximum?' },
  { words: ['appropriate', 'relevant', 'proper', 'correct', 'suitable', 'reasonable'], why: 'Depends on who decides.', ask: 'What is the rule that defines "appropriate" here?' },
  { words: ['etc', 'and so on', 'and/or', 'such as', 'including'], why: 'The list is open-ended.', ask: 'What is the complete list?' },
  { words: ['secure', 'safe', 'flexible', 'scalable', 'optimized', 'optimize'], why: 'A quality goal with no criteria.', ask: 'What specific rule or limit makes it count as done?' },
  { words: ['tbd', 'to be decided', 'later', 'as needed', 'as required'], why: 'An open decision inside the ticket.', ask: 'Who decides this, and by when?' },
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function findVagueWords(text) {
  const found = [];
  const lower = (text || '').toLowerCase();
  for (const rule of VAGUE_RULES) {
    const hits = [];
    for (const w of rule.words) {
      const re = new RegExp(`(^|[^a-z])${escapeRe(w)}([^a-z]|$)`, 'g');
      const count = (lower.match(re) || []).length;
      if (count > 0) hits.push({ word: w, count });
    }
    if (hits.length) found.push({ ...rule, hits });
  }
  return found;
}

// Jira stores descriptions as "ADF" (a JSON tree). This turns it into plain text.
export function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') {
    // Crossed-out text is no longer a requirement.
    return (node.marks || []).some((m) => m.type === 'strike') ? '' : node.text || '';
  }
  if (node.type === 'hardBreak') return '\n';
  if (['mention', 'status', 'emoji'].includes(node.type)) return node.attrs?.text || node.attrs?.shortName || '';
  if (node.type === 'date') {
    const day = new Date(Number(node.attrs?.timestamp));
    return Number.isNaN(day.getTime()) ? '' : day.toISOString().slice(0, 10);
  }
  if (['inlineCard', 'blockCard', 'embedCard'].includes(node.type)) return node.attrs?.url || '';
  if (['tableCell', 'tableHeader'].includes(node.type)) return (node.content || []).map(adfToText).join('').trim() + ' | ';
  const inner = (node.content || []).map(adfToText).join(node.type === 'doc' ? '\n' : '');
  const block = ['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'tableRow'];
  return block.includes(node.type) ? inner + '\n' : inner;
}
