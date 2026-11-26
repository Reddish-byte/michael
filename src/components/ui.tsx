import { ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { STATUS_LABEL, Status } from '../../shared/workflow';
import { ApiError } from '../lib/api';
import { Glass } from './Glass';

export function StatusPill({ s }: { s: string }) {
  const tone = ['completed', 'deposit_paid', 'in_progress', 'paid', 'accepted'].includes(s) ? 'good' : ['cancelled', 'failed', 'rejected'].includes(s) ? 'bad' : ['awaiting_clarification', 'awaiting_payment', 'awaiting_acceptance', 'awaiting_client_feedback', 'pending'].includes(s) ? 'warn' : '';
  return <span className={`sp ${tone ? 'sp--' + tone : ''}`}>{STATUS_LABEL[s as Status] ?? s.replace(/_/g, ' ')}</span>;
}
export const Card = ({ children, className = '', ...r }: { children: ReactNode; className?: string } & React.HTMLAttributes<HTMLElement>) => <Glass as="section" className={`card ${className}`} {...r}>{children}</Glass>;
export const Field = ({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) => (<div className="field"><label>{label}</label>{children}{hint && <span className="tiny muted">{hint}</span>}</div>);
export const Empty = ({ children }: { children: ReactNode }) => <div className="card--flat muted small" style={{ textAlign: 'center', padding: 28 }}>{children}</div>;
export const Stat = ({ n, l }: { n: ReactNode; l: string }) => <Glass className="stat"><b>{n}</b><span>{l}</span></Glass>;

type Toast = { id: number; msg: string; bad?: boolean };
const ToastCtx = createContext<(msg: string, bad?: boolean) => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [t, setT] = useState<Toast | null>(null);
  const show = useCallback((msg: string, bad?: boolean) => { const id = Date.now(); setT({ id, msg, bad }); setTimeout(() => setT((c) => (c?.id === id ? null : c)), 3600); }, []);
  return <ToastCtx.Provider value={show}>{children}{t && <div className={`toast ${t.bad ? 'bad' : ''}`} role="status" aria-live="polite">{t.msg}</div>}</ToastCtx.Provider>;
}
export const errMsg = (e: unknown) => (e instanceof ApiError ? e.message + (e.issues?.length ? ` (${e.issues[0]})` : '') : 'Something went wrong');

/** Load data with refresh. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null); const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn); fnRef.current = fn;
  const reload = useCallback(async () => { try { setData(await fnRef.current()); setError(null); } catch (e) { setError(errMsg(e)); } finally { setLoading(false); } }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setLoading(true); reload(); }, deps);
  return { data, error, loading, reload, setData };
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: [T, string][]; value: T; onChange: (t: T) => void }) {
  return <div className="tabs" role="tablist">{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={value === k} className="tab" onClick={() => onChange(k)}>{l}</button>)}</div>;
}
export const Dots5 = ({ n }: { n: number }) => <span className="dots5" aria-label={`${n} of 5`}>{[1, 2, 3, 4, 5].map((i) => <i key={i} className={i <= n ? 'on' : ''} />)}</span>;
export const Spinner = () => <div className="boot mono muted" style={{ minHeight: '40svh' }}>Loading…</div>;
