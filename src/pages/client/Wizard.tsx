import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Answer, Answers, Category, CATEGORIES, Question, QUESTIONS, isAnswered, visibleQuestions } from '../../../shared/questionnaire';
import { GlassButton } from '../../components/Glass';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { AssetUploader } from './AssetUploader';
import { errMsg, useToast } from '../../components/ui';

export function summarize(q: Question, a?: Answer): string {
  if (!a) return '—';
  const parts: string[] = [];
  if (a.unsure) parts.push('Not sure'); if (a.skipped) parts.push('Skipped');
  for (const v of a.values ?? []) parts.push(q.options?.find((o) => o.value === v)?.label ?? v);
  if (a.other) parts.push(`Other: ${a.other}`); if (a.text) parts.push(a.text);
  if (a.note) parts.push(`(Note: ${a.note})`);
  return parts.join(' · ') || '—';
}

function QuestionView({ q, a, set, onAdvance }: { q: Question; a: Answer; set: (n: Answer) => void; onAdvance: () => void }) {
  const [otherOpen, setOtherOpen] = useState(!!a.other); const [noteOpen, setNoteOpen] = useState(!!a.note);
  useEffect(() => { setOtherOpen(!!a.other); setNoteOpen(!!a.note); }, [q.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const vals = a.values ?? [];
  const pick = (v: string) => {
    if (q.type === 'single') { const first = !isAnswered(a); set({ ...a, values: [v], other: undefined, unsure: false, skipped: false }); setOtherOpen(false); if (first && !a.note) setTimeout(onAdvance, 320); }
    else set({ ...a, values: vals.includes(v) ? vals.filter((x) => x !== v) : [...vals, v], unsure: false, skipped: false });
  };
  return (
    <div className="stack stack--lg">
      <div className="stack"><h2 className="wiz__q">{q.prompt}</h2>{q.help && <p className="wiz__help">{q.help}</p>}{q.type === 'multi' && <p className="tiny muted" style={{ marginTop: -8 }}>Select all that apply</p>}</div>
      {q.type === 'text' ? (
        <div className="stack">
          <textarea className="textarea" rows={6} value={a.text ?? ''} placeholder="Write it in your own words…" aria-label={q.prompt} onChange={(e) => set({ ...a, text: e.target.value, unsure: false, skipped: false })} />
          {q.allowUnsure && <button className="opt opt--soft" aria-pressed={!!a.unsure} onClick={() => set({ ...a, unsure: !a.unsure, text: a.unsure ? a.text : '' })}>I’m not sure yet</button>}
        </div>
      ) : (
        <div className="opts">
          {q.options!.map((o) => (<button key={o.value} className="opt" aria-pressed={vals.includes(o.value)} onClick={() => pick(o.value)}><span>{o.label}{o.hint && <small>{o.hint}</small>}</span></button>))}
          {q.allowOther && <button className="opt opt--soft" aria-pressed={otherOpen} onClick={() => { const n = !otherOpen; setOtherOpen(n); if (n) set({ ...a, values: q.type === 'single' ? [] : vals, unsure: false, skipped: false }); else set({ ...a, other: undefined }); }}>Other — I’ll describe it</button>}
          {q.allowUnsure && <button className="opt opt--soft" aria-pressed={!!a.unsure} onClick={() => { set({ values: [], other: undefined, unsure: !a.unsure, note: a.note }); setOtherOpen(false); }}>I’m not sure</button>}
        </div>
      )}
      {otherOpen && q.type !== 'text' && <input className="input" autoFocus placeholder={q.type === 'multi' ? 'Describe it (separate several with commas)' : 'Describe it in your own words'} value={a.other ?? ''} aria-label="Your own answer" onChange={(e) => set({ ...a, other: e.target.value, unsure: false, skipped: false })} />}
      {(q.allowNote || q.type !== 'text') && (noteOpen ? <textarea className="textarea" rows={3} style={{ minHeight: 84 }} placeholder="Anything you’d like to add? (optional)" value={a.note ?? ''} onChange={(e) => set({ ...a, note: e.target.value })} /> : <button className="link small" style={{ alignSelf: 'flex-start' }} onClick={() => setNoteOpen(true)}>＋ Add a note</button>)}
    </div>
  );
}

export default function Wizard({ enquiry, initial, onSubmitted }: { enquiry: any; initial: Answers; onSubmitted: () => void }) {
  const { user, profile, refresh } = useAuth(); const nav = useNavigate(); const toast = useToast();
  const category = enquiry.category as Category;
  const [answers, setAnswers] = useState<Answers>(initial); const [custom, setCustom] = useState<string>(enquiry.custom_requirements ?? ''); const [title, setTitle] = useState<string>(enquiry.title ?? '');
  const [name, setName] = useState(user?.name ?? ''); const [business, setBusiness] = useState(profile?.business ?? '');
  const [step, setStep] = useState(() => Math.min(enquiry.current_step ?? 0, 999)); const [drawer, setDrawer] = useState(false);
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle'); const [submitting, setSubmitting] = useState(false);
  const dirty = useRef<Set<string>>(new Set()); const meta = useRef({ custom: false, title: false }); const timer = useRef<number>(0);

  const visible = useMemo(() => visibleQuestions(category, answers), [category, answers]);
  const flow = useMemo(() => ['intro', ...visible.map((q) => q.id), 'assets', 'review'], [visible]);
  const idx = Math.max(0, Math.min(step, flow.length - 1)); const cur = flow[idx];
  const q = visible.find((x) => x.id === cur);
  const answersRef = useRef(answers); answersRef.current = answers;

  const flush = useCallback(async (immediate = false) => {
    window.clearTimeout(timer.current);
    const run = async () => {
      const ids = [...dirty.current]; if (!ids.length && !meta.current.custom && !meta.current.title && !immediate) return;
      const vis = new Set(visibleQuestions(category, answersRef.current).map((x) => x.id));
      const body: any = { answers: Object.fromEntries(ids.filter((i) => vis.has(i)).map((i) => [i, answersRef.current[i] ?? { skipped: false }])), current_step: stepRef.current };
      if (meta.current.custom) body.custom_requirements = customRef.current; if (meta.current.title) body.title = titleRef.current;
      setSaved('saving');
      try { await api(`/enquiries/${enquiry.id}/answers`, { method: 'PUT', body }); ids.forEach((i) => dirty.current.delete(i)); meta.current = { custom: false, title: false }; setSaved('saved'); } catch (e) { setSaved('error'); toast(errMsg(e), true); }
    };
    if (immediate) await run(); else timer.current = window.setTimeout(run, 700);
  }, [category, enquiry.id, toast]);
  const stepRef = useRef(step); stepRef.current = step; const customRef = useRef(custom); customRef.current = custom; const titleRef = useRef(title); titleRef.current = title;

  const setAnswer = (id: string, a: Answer) => { setAnswers((p) => ({ ...p, [id]: a })); dirty.current.add(id); setSaved('idle'); flush(); };
  const go = (n: number) => { setStep(n); stepRef.current = n; window.scrollTo({ top: 0 }); flush(true); };
  useEffect(() => () => { window.clearTimeout(timer.current); }, []);
  useEffect(() => { const h = () => { if (dirty.current.size || meta.current.custom) flush(true); }; addEventListener('pagehide', h); return () => removeEventListener('pagehide', h); }, [flush]);

  const saveProfile = async () => { try { await api('/me', { method: 'PATCH', body: { name, business } }); await refresh(); } catch { /* non-fatal */ } };
  const canNext = cur === 'intro' ? name.trim().length > 1 : q ? (q.optional || isAnswered(answers[q.id])) : true;
  const next = async () => { if (cur === 'intro') { await saveProfile(); meta.current.title = true; } go(idx + 1); };
  const submit = async () => {
    setSubmitting(true); await flush(true);
    try { await api(`/enquiries/${enquiry.id}/submit`, { method: 'POST' }); onSubmitted(); } catch (e) { toast(errMsg(e), true); setSubmitting(false); }
  };
  const pct = Math.round((idx / (flow.length - 1)) * 100);
  const catLabel = CATEGORIES.find((c) => c.value === category)?.label;

  return (
    <div className="wiz app">
      <div className="wiz__bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${pct}%` }} /></div>
      <div className="wiz__head"><Link to="/app" className="link small">← Save & exit</Link><span className="eyebrow">{catLabel} · {enquiry.ref}</span><span className={`saved ${saved === 'saved' ? 'on' : ''}`} aria-live="polite">{saved === 'saving' ? 'Saving…' : saved === 'saved' ? 'Saved ✓' : saved === 'error' ? 'Not saved' : 'Autosave on'}</span></div>
      <main className="wiz__main" key={cur}>
        {cur === 'intro' && (
          <div className="stack stack--lg cine__rise" style={{ animationDuration: '0.7s' }}>
            <div className="stack"><h2 className="wiz__q">Let’s start with you.</h2><p className="wiz__help">Just enough so I know who I’m talking to. Everything else is one question at a time.</p></div>
            <div className="field"><label htmlFor="n">Your name</label><input id="n" className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Full name" /></div>
            <div className="field"><label htmlFor="b">Business or organisation <span className="muted">(optional)</span></label><input id="b" className="input" autoComplete="organization" value={business} onChange={(e) => setBusiness(e.target.value)} /></div>
            <div className="field"><label htmlFor="t">Give the project a working name <span className="muted">(optional)</span></label><input id="t" className="input" value={title} onChange={(e) => { setTitle(e.target.value); meta.current.title = true; flush(); }} placeholder="e.g. New online store" /></div>
          </div>
        )}
        {q && <QuestionView q={q} a={answers[q.id] ?? {}} set={(a) => setAnswer(q.id, a)} onAdvance={() => go(idx + 1)} />}
        {cur === 'assets' && (
          <div className="stack stack--lg"><div className="stack"><h2 className="wiz__q">Anything to show me?</h2><p className="wiz__help">Logos, brand guidelines, photos, videos, documents, screenshots or references you like. Optional — you can add more later from your portal.</p></div>
            <AssetUploader enquiryId={enquiry.id} /></div>
        )}
        {cur === 'review' && (
          <div className="stack stack--lg">
            <div className="stack"><h2 className="wiz__q">Look right?</h2><p className="wiz__help">Tap any answer to change it. Nothing is final — I’ll come back with questions if anything is unclear.</p></div>
            <div className="stack">{visible.map((vq, i) => (<button key={vq.id} className="opt" style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 4 }} onClick={() => go(i + 1)}><small>{vq.prompt}</small><span>{summarize(vq, answers[vq.id])}</span></button>))}</div>
            <div className="field"><label htmlFor="cr">Custom requirements <span className="muted">— anything that doesn’t fit above</span></label><textarea id="cr" className="textarea" value={custom} onChange={(e) => { setCustom(e.target.value); meta.current.custom = true; flush(); }} /></div>
          </div>
        )}
      </main>
      <button className="btn btn--sm" style={{ position: 'fixed', right: 14, bottom: 'calc(88px + var(--safe-b))', zIndex: 35 }} onClick={() => setDrawer(true)}>{custom.trim() ? '✎ Custom requirements' : '＋ Custom requirements'}</button>
      <div className="wiz__foot">
        <GlassButton onClick={() => go(Math.max(0, idx - 1))} disabled={idx === 0}>Back</GlassButton>
        {cur === 'review' ? <GlassButton variant="primary" arrow disabled={submitting} onClick={submit}>{submitting ? 'Submitting…' : 'Submit enquiry'}</GlassButton>
          : <div className="row">{q?.optional && !isAnswered(answers[q.id]) && <button className="link" onClick={() => { setAnswer(q.id, { skipped: true }); go(idx + 1); }}>Skip</button>}<GlassButton variant="primary" arrow disabled={!canNext} onClick={next}>{cur === 'assets' ? 'Continue' : 'Next'}</GlassButton></div>}
      </div>
      {drawer && (<div className="drawer" onClick={() => { setDrawer(false); flush(true); }}><div className="drawer__sheet" role="dialog" aria-label="Custom requirements" onClick={(e) => e.stopPropagation()}>
        <h3>Custom requirements</h3><p className="muted small">Anything that doesn’t fit the questions — specific features, constraints, inspiration, deadlines. Saved automatically.</p>
        <textarea className="textarea" autoFocus rows={7} value={custom} onChange={(e) => { setCustom(e.target.value); meta.current.custom = true; flush(); }} /><GlassButton variant="primary" onClick={() => { setDrawer(false); flush(true); }}>Done</GlassButton></div></div>)}
      {QUESTIONS.length === 0 && nav.length === 0 ? null : null}
    </div>
  );
}
