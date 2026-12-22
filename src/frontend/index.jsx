import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Stack, Inline, Heading, Text, Strong, Lozenge, SectionMessage, Button, LoadingButton,
  Spinner, Box, Tag, TagGroup, Textfield, TextArea, Modal, ModalTransition, ModalHeader,
  ModalTitle, ModalBody, ModalFooter, Toggle, Label, UserPicker, User, xcss, useProductContext,
} from '@forge/react';
import { invoke, router } from '@forge/bridge';

/*
 * Ticket Check — the panel shown under the description of every Jira ticket (Stage 1).
 *
 * Flow on screen:
 *   1. Review   : findings grouped as BLOCKING and TO REVIEW. One line each: tag, statement, question, source.
 *   2. Answer   : "Answer" opens a finding in place, with answer options and "Other…". Save answer.
 *   3. Answered : saved answers move to the RESOLVED list. They are stored on the ticket (not in its text).
 *   Copy questions : shows all open questions as plain text to copy and paste anywhere.
 *   4. Review decisions (Stage 2): each answer becomes one editable line.
 *   5. Add: the lines go under a "Decisions" heading at the END of the description, with Undo.
 *   Edit sources (Stage 3): Confluence pages and same-epic tickets, set once per project.
 *   Mention a teammate (Stage 4): posts a Jira comment with an @mention; the finding shows "Waiting".
 *
 * Product rules (see decisions-log.md): each finding is said once, blocking first,
 * the ticket text is never changed in this stage, wording works for any team.
 */

// How each finding type looks. Lozenge appearances are Atlassian's built-in colours.
const TAGS = {
  conflict: { label: 'Conflict', appearance: 'removed' },
  unclear: { label: 'Unclear', appearance: 'removed' },
  contradicts: { label: 'Contradicts', appearance: 'removed' },
  already_built: { label: 'Already built', appearance: 'new' },
  overlaps: { label: 'Overlaps', appearance: 'moved' },
};

// Styles for the rows (xcss uses Atlassian design tokens, so it follows light and dark mode).
const rowStyle = xcss({ paddingBlock: 'space.100', borderBottomWidth: 'border.width', borderBottomStyle: 'solid', borderBottomColor: 'color.border' });
const openStyle = xcss({ padding: 'space.150', borderRadius: 'border.radius', backgroundColor: 'color.background.selected', borderWidth: 'border.width', borderStyle: 'solid', borderColor: 'color.border.selected' });

// A source worth showing: another ticket's key (the current ticket is implied).
// A statement always ends with punctuation.
const withStop = (t) => String(t || '').trim().replace(/[.!?:]?$/, (m) => m || '.');

// Statement + question as one readable text (adds a full stop if the statement has none).
const asSentence = (f) => `${String(f.text).trim().replace(/[.!?:]?$/, (m) => m || '.')} ${f.question}`;

// Call the backend. If it fails or times out, return an error message, so the panel never stays stuck on "loading".
const call = async (name, payload) => {
  try {
    return await invoke(name, payload);
  } catch (e) {
    console.error(name, e);
    return { error: 'Something went wrong or it took too long. Try again.' };
  }
};

const isOtherTicket = (src) => !!src && !/^this ticket$/i.test(src.trim());

const App = () => {
  const context = useProductContext();
  const issueKey = context?.extension?.issue?.key;

  const [loading, setLoading] = useState(true);
  const [check, setCheck] = useState(null);       // last check: { at, findings, sources }
  const [answers, setAnswers] = useState([]);     // saved answers
  const [running, setRunning] = useState(false);  // a check is running
  const [message, setMessage] = useState(null);   // { appearance, text }
  const [stale, setStale] = useState(false);      // the ticket was edited after the last check

  const [openId, setOpenId] = useState(null);     // the finding that is open for answering
  const [picked, setPicked] = useState(null);     // the option picked in the open finding
  const [other, setOther] = useState('');         // text typed under "Other…"
  const [showOther, setShowOther] = useState(false);
  const [saving, setSaving] = useState(false);
  // Stage 4: mention a teammate (inside the open finding)
  const [mentioning, setMentioning] = useState(false);
  const [mentionUser, setMentionUser] = useState(null); // accountId
  const [mentionMsg, setMentionMsg] = useState('');

  // Stage 2: decisions
  const [lastAdded, setLastAdded] = useState(null);   // what the last "Add" put in the description (for Undo)
  const [reviewing, setReviewing] = useState(false);  // the "Review decisions" view is open
  const [suggestions, setSuggestions] = useState([]); // [{ findingId, question, answer, text }]
  const [edits, setEdits] = useState({});             // findingId -> text typed by the user
  const [resetKeys, setResetKeys] = useState({});     // findingId -> number, bumps to reset a text box
  const [busy, setBusy] = useState(null);             // 'suggest' | 'add' | 'undo' | null

  // Stage 3: sources window
  const [srcOpen, setSrcOpen] = useState(false);
  const [srcPages, setSrcPages] = useState([]);       // [{ id, title }]
  const [srcEpic, setSrcEpic] = useState(true);
  const [srcUrl, setSrcUrl] = useState('');
  const [srcUrlKey, setSrcUrlKey] = useState(0);      // bumps to clear the link box
  const [srcMsg, setSrcMsg] = useState(null);
  const [srcBusy, setSrcBusy] = useState(null);       // 'load' | 'add' | 'save' | null

  const [copyText, setCopyText] = useState(null); // text shown in the copy window (null = closed)
  const [copyTitle, setCopyTitle] = useState('Copy questions');

  // Put a fresh state from the backend on screen.
  const applyState = (res) => {
    if (res?.error) { setMessage({ appearance: 'error', text: res.error }); return false; }
    if (res?.warning) setMessage({ appearance: 'warning', text: res.warning });
    if ('check' in (res || {})) setCheck(res.check);
    if (Array.isArray(res?.answers)) setAnswers(res.answers);
    if ('lastAdded' in (res || {})) setLastAdded(res.lastAdded);
    if ('stale' in (res || {})) setStale(res.stale);
    return true;
  };

  // Load what was saved when the panel opens.
  useEffect(() => {
    if (!issueKey) return;
    (async () => {
      setLoading(true);
      applyState(await call('getState'));
      setLoading(false);
    })();
  }, [issueKey]);

  // Run a new check.
  const runCheck = async () => {
    setRunning(true);
    setMessage(null);
    closeFinding();
    const res = await call('checkTicket');
    if (res?.empty) setMessage({ appearance: 'warning', text: 'This ticket has no description yet. Add the requirement first.' });
    else applyState(res);
    setRunning(false);
  };

  // Open / close one finding for answering.
  const resetMention = () => { setMentioning(false); setMentionUser(null); setMentionMsg(''); };
  const openFinding = (id) => { setOpenId(id); setPicked(null); setOther(''); setShowOther(false); resetMention(); };
  const closeFinding = () => { setOpenId(null); setPicked(null); setOther(''); setShowOther(false); resetMention(); };

  // Save the answer of the open finding.
  const saveAnswer = async () => {
    const answer = showOther ? other.trim() : picked;
    if (!answer) return;
    setSaving(true);
    const ok = applyState(await call('saveAnswer', { findingId: openId, answer }));
    setSaving(false);
    if (ok) closeFinding();
  };

  // Post the @mention comment for the open finding.
  const postMention = async (f) => {
    const message = (mentionMsg || asSentence(f)).trim();
    setSaving(true);
    const ok = applyState(await call('mentionTeammate', { findingId: f.id, accountId: mentionUser, message }));
    setSaving(false);
    if (ok) { resetMention(); closeFinding(); setMessage({ appearance: 'success', text: 'Comment posted. Your teammate gets a Jira notification.' }); }
  };

  // Take an answer back, so the finding is open again.
  const undoAnswer = async (findingId) => {
    applyState(await call('removeAnswer', { findingId }));
  };

  // ----- Stage 2 actions -----

  // Open "Review decisions": ask the backend for suggested wording.
  const openReview = async () => {
    setBusy('suggest');
    setMessage(null);
    closeFinding();
    const res = await call('suggestDecisions');
    setBusy(null);
    if (res?.error) { setMessage({ appearance: 'error', text: res.error }); return; }
    setSuggestions(res.suggestions || []);
    setEdits({});
    setReviewing(true);
  };

  // Put a line back to the suggested wording (the text box is rebuilt with the suggestion).
  const resetLine = (id) => {
    setEdits((e) => { const n = { ...e }; delete n[id]; return n; });
    setResetKeys((k) => ({ ...k, [id]: (k[id] || 0) + 1 }));
  };

  // Add the reviewed lines to the description, then reload so Jira shows the new text.
  const addDecisions = async () => {
    const items = suggestions.map((sg) => ({ findingId: sg.findingId, text: (edits[sg.findingId] ?? sg.text).trim() }));
    setBusy('add');
    const ok = applyState(await call('addDecisions', { items }));
    setBusy(null);
    if (ok) {
      setReviewing(false);
      try { router.reload(); } catch (e) { setMessage({ appearance: 'success', text: 'Added. Refresh the page to see it in the description.' }); }
    }
  };

  // Remove exactly the lines added last time.
  const undoDecisions = async () => {
    setBusy('undo');
    const ok = applyState(await call('undoDecisions'));
    setBusy(null);
    if (ok) { try { router.reload(); } catch (e) { /* the panel already shows the new state */ } }
  };

  // ----- Stage 3: sources window -----
  const openSources = async () => {
    setSrcOpen(true); setSrcMsg(null); setSrcBusy('load');
    const res = await call('getSources');
    setSrcBusy(null);
    if (res?.error) { setSrcMsg(res.error); return; }
    setSrcPages(res.sources?.pages || []);
    setSrcEpic(res.sources?.sameEpic !== false);
  };
  const addPage = async () => {
    if (!srcUrl.trim()) return;
    setSrcBusy('add'); setSrcMsg(null);
    const res = await call('resolvePage', { url: srcUrl });
    setSrcBusy(null);
    if (res?.error) { setSrcMsg(res.error); return; }
    if (srcPages.some((x) => x.id === res.page.id)) { setSrcMsg('That page is already in the list.'); return; }
    if (srcPages.length >= 4) { setSrcMsg('You can add up to 4 pages.'); return; }
    setSrcPages([...srcPages, res.page]);
    setSrcUrl(''); setSrcUrlKey((k) => k + 1);
  };
  const saveSources = async () => {
    setSrcBusy('save'); setSrcMsg(null);
    const res = await call('saveSources', { pages: srcPages, sameEpic: srcEpic });
    setSrcBusy(null);
    if (res?.error) { setSrcMsg(res.error); return; }
    setSrcOpen(false);
    setMessage({ appearance: 'information', text: 'Sources saved. Run Re-check to use them.' });
  };

  if (loading) return <Spinner label="Loading Ticket Check" />;

  // ----- Work out what to show -----
  const answeredIds = new Set(answers.map((a) => a.findingId));
  const findings = check?.findings || [];
  const open = findings.filter((f) => !answeredIds.has(f.id));
  const blocking = open.filter((f) => f.severity === 'blocking');
  const review = open.filter((f) => f.severity !== 'blocking');
  // "Ready" only when the check was complete: every source was read and nothing was left out.
  const failedSources = check?.failed || [];
  const incomplete = failedSources.length > 0 || !!check?.more || stale;
  const ready = !!check && blocking.length === 0 && !incomplete;
  const notes = [
    stale && 'This ticket was edited after the last check. Re-check to update the results.',
    failedSources.length > 0 && `Could not read: ${failedSources.join(', ')}. The check may have missed something.`,
    check?.more && 'There are more findings than shown here. Answer these, then re-check.',
    check?.unverified > 0 && `${check.unverified} possible finding${check.unverified > 1 ? 's were' : ' was'} left out because the source could not be confirmed.`,
    check?.limits?.length > 0 && `Only partly read: ${check.limits.join(', ')}.`,
  ].filter(Boolean);
  const pending = answers.filter((a) => !a.added); // answered, not yet in the description

  // Plain text for "Copy questions": numbered questions with their answer options.
  const questionsText = (list) => {
    const lines = [`${issueKey}: open questions`];
    list.forEach((f, i) => {
      lines.push(`${i + 1}. ${asSentence(f)}${f.severity === 'blocking' ? '' : ' (to review)'}`);
      if (f.options?.length) lines.push('   ' + f.options.map((o, j) => `${String.fromCharCode(97 + j)}) ${o}`).join('   '));
    });
    return lines.join('\n');
  };

  // One finding row (closed or open). A plain function (not a component), so the text box keeps focus while typing.
  const renderFinding = (f) => {
    const tag = TAGS[f.tag] || TAGS.unclear;
    // Red means blocking. A 'to review' finding is never red, whatever its type.
    const appearance = f.severity !== 'blocking' && tag.appearance === 'removed' ? 'moved' : tag.appearance;
    const isOpen = openId === f.id;
    const canSave = showOther ? other.trim().length > 0 : !!picked;
    return (
      <Box key={f.id} xcss={isOpen ? openStyle : rowStyle}>
        <Stack space="space.100">
          <Inline space="space.150" alignBlock="start" spread="space-between">
            <Stack space="space.075">
              {/* Tag on its own line, so it is never squeezed by long text */}
              <Inline space="space.100" alignBlock="center">
                <Lozenge appearance={appearance}>{tag.label}</Lozenge>
                {f.asked && <Lozenge appearance="inprogress">Waiting</Lozenge>}
                {isOtherTicket(f.source) && <Text size="small" color="color.text.subtle">{`From ${f.source}`}</Text>}
              </Inline>
              <Text><Strong>{withStop(f.text)}</Strong> {f.question}</Text>
              {f.asked && (
                <Inline space="space.075" alignBlock="center">
                  <Text size="small" color="color.text.subtle">Asked</Text>
                  <User accountId={f.asked.accountId} />
                  <Text size="small" color="color.text.subtle">· the reply will be in the comments</Text>
                </Inline>
              )}
            </Stack>
            {!isOpen && <Button appearance="subtle" onClick={() => openFinding(f.id)}>Answer</Button>}
          </Inline>

          {isOpen && (
            <Stack space="space.150">
              <Inline space="space.100" shouldWrap>
                {(f.options || []).map((o) => (
                  <Button key={o} isSelected={!showOther && picked === o} onClick={() => { setPicked(o); setShowOther(false); }}>{o}</Button>
                ))}
                <Button isSelected={showOther} onClick={() => { setShowOther(true); setPicked(null); }}>Other…</Button>
              </Inline>
              {/* No `value` prop on purpose: fast typing is never overwritten */}
              {showOther && (
                <Textfield placeholder="Type your answer" onChange={(e) => setOther(e.target.value)} />
              )}
              <Inline space="space.100" alignBlock="center">
                <Text color="color.text.subtle">Don't know yet?</Text>
                <Button appearance="link" onClick={() => { setCopyTitle('Copy question'); setCopyText(questionsText([f])); }}>Copy this question</Button>
                <Text color="color.text.subtle">·</Text>
                <Button appearance="link" isSelected={mentioning} onClick={() => setMentioning(!mentioning)}>Mention a teammate</Button>
              </Inline>
              {mentioning && (
                <Stack space="space.100">
                  <UserPicker label="Ask a teammate" name="tc-mention" placeholder="Search for a person" onChange={(u) => setMentionUser(u?.id || null)} />
                  <Label labelFor="tc-mention-msg">Message · you can edit it</Label>
                  {/* Uncontrolled on purpose: typing is never lost */}
                  <TextArea id="tc-mention-msg" defaultValue={asSentence(f)} minimumRows={2} resize="vertical" onChange={(e) => setMentionMsg(e.target.value)} />
                  <Text size="small" color="color.text.subtle">Posts a comment on this ticket. They get a Jira notification.</Text>
                  <Inline space="space.100">
                    <LoadingButton appearance="primary" isLoading={saving} isDisabled={!mentionUser} onClick={() => postMention(f)}>Post comment</LoadingButton>
                    <Button onClick={resetMention}>Cancel</Button>
                  </Inline>
                </Stack>
              )}
              {!mentioning && (
                <Inline space="space.100">
                  <LoadingButton appearance="primary" isLoading={saving} isDisabled={!canSave} onClick={saveAnswer}>Save answer</LoadingButton>
                  <Button onClick={closeFinding}>Cancel</Button>
                </Inline>
              )}
            </Stack>
          )}
        </Stack>
      </Box>
    );
  };

  return (
    <Stack space="space.200">
      {/* Header: status and Re-check */}
      <Inline space="space.150" alignBlock="center" spread="space-between">
        <Inline space="space.150" alignBlock="center">
          {check && ready && <Lozenge appearance="success">Ready</Lozenge>}
          {check && !ready && blocking.length > 0 && <Lozenge appearance="removed">Not ready</Lozenge>}
          {check && !ready && blocking.length === 0 && <Lozenge appearance="moved">{stale ? 'Re-check needed' : 'Incomplete'}</Lozenge>}
          {check && (
            <Text color="color.text.subtle">
              {blocking.length === 0 ? 'No blocking findings' : `${blocking.length} blocking`}{review.length ? ` · ${review.length} to review` : ''}
            </Text>
          )}
        </Inline>
        {check && <LoadingButton isLoading={running} onClick={runCheck}>Re-check</LoadingButton>}
      </Inline>

      {message && <SectionMessage appearance={message.appearance}><Text>{message.text}</Text></SectionMessage>}

      {/* After an Add: say what changed, offer Undo */}
      {lastAdded?.items?.length > 0 && !reviewing && (
        <SectionMessage appearance="success">
          <Inline space="space.150" alignBlock="center" spread="space-between">
            <Text>{`${lastAdded.items.length} decision${lastAdded.items.length > 1 ? 's' : ''} added to the description.`}</Text>
            <LoadingButton appearance="link" isLoading={busy === 'undo'} onClick={undoDecisions}>Undo</LoadingButton>
          </Inline>
        </SectionMessage>
      )}

      {/* Review decisions: one editable line per answer */}
      {reviewing && (
        <Stack space="space.200">
          <Inline space="space.100" alignBlock="center">
            <Heading as="h5">Review decisions</Heading>
            <Text color="color.text.subtle">{`${suggestions.length} answer${suggestions.length > 1 ? 's' : ''} → ${suggestions.length} decision${suggestions.length > 1 ? 's' : ''}`}</Text>
          </Inline>
          <Text color="color.text.subtle">Added under a "Decisions" heading at the end of the description. The rest of the ticket isn't touched.</Text>
          {suggestions.map((sg) => {
            const edited = edits[sg.findingId] !== undefined && edits[sg.findingId] !== sg.text;
            return (
              <Box key={sg.findingId} xcss={rowStyle}>
                <Stack space="space.100">
                  <Text><Strong>{sg.question}</Strong></Text>
                  <Text size="small" color="color.text.subtle">{`Your answer: ${sg.answer}`}</Text>
                  {/* Uncontrolled on purpose (defaultValue): typing is never lost. The key rebuilds it on "Reset". */}
                  <TextArea
                    key={`${sg.findingId}-${resetKeys[sg.findingId] || 0}`}
                    defaultValue={sg.text}
                    minimumRows={2}
                    resize="vertical"
                    onChange={(e) => { const v = e.target.value; setEdits((x) => ({ ...x, [sg.findingId]: v })); }}
                  />
                  {edited
                    ? <Inline space="space.100" alignBlock="center"><Lozenge appearance="inprogress">Edited by you</Lozenge><Button appearance="link" onClick={() => resetLine(sg.findingId)}>Reset to suggestion</Button></Inline>
                    : <Text size="small" color="color.text.subtle">Suggested wording · you can edit it</Text>}
                </Stack>
              </Box>
            );
          })}
          {blocking.length > 0 && (
            <SectionMessage appearance="warning">
              <Text>{`Still open: ${blocking.length} blocking. The ticket stays Not ready until ${blocking.length > 1 ? 'they are' : 'it is'} answered.`}</Text>
            </SectionMessage>
          )}
          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={busy === 'add'} onClick={addDecisions}>
              {`Add ${suggestions.length} decision${suggestions.length > 1 ? 's' : ''} to the ticket`}
            </LoadingButton>
            <Button onClick={() => setReviewing(false)}>Back</Button>
          </Inline>
        </Stack>
      )}

      {/* First time on this ticket */}
      {!check && !reviewing && (
        <Stack space="space.150">
          <Text>Check this ticket against your project's sources (Confluence pages, related tickets) and find the guesses before development starts.</Text>
          <Inline space="space.100">
            <LoadingButton appearance="primary" isLoading={running} onClick={runCheck}>Run Ticket Check</LoadingButton>
            <Button onClick={openSources}>Edit sources</Button>
          </Inline>
        </Stack>
      )}

      {/* What was read */}
      {check && !reviewing && (
        <Stack space="space.050">
          <Inline space="space.100" alignBlock="center">
            <Text size="small" color="color.text.subtle">Checked against</Text>
            <Button appearance="subtle" spacing="compact" onClick={openSources}>Edit sources</Button>
          </Inline>
          <TagGroup>
            <Tag text="This ticket" />
            {check.sources?.parent && <Tag text={check.sources.parent} />}
            {(check.sources?.linked || []).map((k) => <Tag key={k} text={k} />)}
            {(check.sources?.pages || []).map((t) => <Tag key={t} text={t} />)}
            {check.sources?.epic?.length > 0 && <Tag text={`${check.sources.epic.length} ticket${check.sources.epic.length > 1 ? 's' : ''} in this epic`} />}
          </TagGroup>
        </Stack>
      )}

      {/* What the reader should know about this check */}
      {check && !reviewing && notes.map((n) => <Text key={n} size="small" color="color.text.subtle">{n}</Text>)}

      {/* Findings */}
      {!reviewing && blocking.length > 0 && (
        <Stack space="space.050">
          <Heading as="h5">{`Blocking · ${blocking.length}`}</Heading>
          {blocking.map(renderFinding)}
        </Stack>
      )}
      {!reviewing && review.length > 0 && (
        <Stack space="space.050">
          <Heading as="h5">{`To review · ${review.length}`}</Heading>
          {review.map(renderFinding)}
        </Stack>
      )}
      {!reviewing && check && !incomplete && !(check.unverified > 0) && open.length === 0 && answers.length === 0 && (
        <SectionMessage appearance="success"><Text>No open questions found in this ticket and the sources listed above.</Text></SectionMessage>
      )}

      {/* Answers given so far */}
      {!reviewing && answers.length > 0 && (
        <Stack space="space.050">
          <Heading as="h5">{`Resolved · ${answers.length}`}</Heading>
          {answers.map((a) => (
            <Box key={a.findingId} xcss={rowStyle}>
              <Inline space="space.150" alignBlock="start" spread="space-between">
                <Stack space="space.075">
                  <Inline>{a.added ? <Lozenge appearance="success">Added</Lozenge> : <Lozenge appearance="success">Answered</Lozenge>}</Inline>
                  <Text><Strong>{a.added ? a.decision || a.answer : a.answer}</Strong></Text>
                  <Text size="small" color="color.text.subtle">{a.question}</Text>
                </Stack>
                {/* An added decision lives in the description now; it is changed there (or with Undo). */}
                {!a.added && <Button appearance="subtle" onClick={() => undoAnswer(a.findingId)}>Change</Button>}
              </Inline>
            </Box>
          ))}
        </Stack>
      )}

      {/* Footer */}
      {check && !reviewing && (
        <Inline space="space.150" alignBlock="center" spread="space-between">
          <Text size="small" color="color.text.subtle">
            {pending.length ? 'Answers are saved here. The ticket text changes only when you add decisions.' : 'Answers are saved here. The ticket text isn\'t changed.'}
          </Text>
          <Inline space="space.100">
            {open.length > 0 && <Button onClick={() => { setCopyTitle('Copy questions'); setCopyText(questionsText(open)); }}>Copy questions</Button>}
            {pending.length > 0 && (
              <LoadingButton appearance="primary" isLoading={busy === 'suggest'} onClick={openReview}>
                {`Review ${pending.length} decision${pending.length > 1 ? 's' : ''}`}
              </LoadingButton>
            )}
          </Inline>
        </Inline>
      )}

      {/* Sources window: set once per project */}
      <ModalTransition>
        {srcOpen && (
          <Modal onClose={() => setSrcOpen(false)}>
            <ModalHeader><ModalTitle>Sources for Ticket Check</ModalTitle></ModalHeader>
            <ModalBody>
              <Stack space="space.200">
                <Text>Set once for this project. Every check reads only what's listed here, plus the ticket's parent and linked tickets.</Text>
                {srcBusy === 'load' ? <Spinner label="Loading sources" /> : (
                  <Stack space="space.200">
                    <Heading as="h5">Documents</Heading>
                    {srcPages.length === 0 && <Text color="color.text.subtle">No pages yet. Add a BRD, a user guide or any page that explains how the system works.</Text>}
                    {srcPages.map((pg) => (
                      <Inline key={pg.id} spread="space-between" alignBlock="center">
                        <Text>{pg.title}</Text>
                        <Button appearance="subtle" onClick={() => setSrcPages(srcPages.filter((x) => x.id !== pg.id))}>Remove</Button>
                      </Inline>
                    ))}
                    <Stack space="space.075">
                      <Label labelFor="tc-page-url">Add a Confluence page</Label>
                      <Inline space="space.100" alignBlock="center">
                        <Box xcss={xcss({ flexGrow: 1 })}>
                          {/* Uncontrolled on purpose: pasting and typing are never lost. The key clears it after adding. */}
                          <Textfield key={srcUrlKey} id="tc-page-url" placeholder="Paste the page link" onChange={(e) => setSrcUrl(e.target.value)} />
                        </Box>
                        <LoadingButton isLoading={srcBusy === 'add'} onClick={addPage}>Add</LoadingButton>
                      </Inline>
                    </Stack>
                    <Heading as="h5">Tickets</Heading>
                    <Inline spread="space-between" alignBlock="center">
                      <Stack space="space.025">
                        <Text>Other tickets in the same epic</Text>
                        <Text size="small" color="color.text.subtle">Finds things already built and work that overlaps</Text>
                      </Stack>
                      <Toggle id="tc-same-epic" isChecked={srcEpic} onChange={() => setSrcEpic(!srcEpic)} />
                    </Inline>
                  </Stack>
                )}
                {srcMsg && <SectionMessage appearance="warning"><Text>{srcMsg}</Text></SectionMessage>}
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button onClick={() => setSrcOpen(false)}>Cancel</Button>
              <LoadingButton appearance="primary" isLoading={srcBusy === 'save'} onClick={saveSources}>Save</LoadingButton>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>

      {/* Copy window: plain text to select and copy */}
      <ModalTransition>
        {copyText !== null && (
          <Modal onClose={() => setCopyText(null)}>
            <ModalHeader><ModalTitle>{copyTitle}</ModalTitle></ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>Click in the box, press Ctrl+A then Ctrl+C, and paste it into an email, a chat or your meeting notes.</Text>
                {/* A read-only text area wraps long lines and is easy to select (Ctrl+A, Ctrl+C) */}
                <TextArea isReadOnly value={copyText} minimumRows={8} resize="vertical" />
              </Stack>
            </ModalBody>
            <ModalFooter><Button appearance="primary" onClick={() => setCopyText(null)}>Done</Button></ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
