import { FormEvent, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { TraceHeading } from '../../components/Trace';
import { Glass, GlassButton } from '../../components/Glass';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { errMsg } from '../../components/ui';

declare global { interface Window { google?: any } }

export default function Auth() {
  const { user, refresh, config } = useAuth(); const nav = useNavigate(); const [sp] = useSearchParams();
  const next = sp.get('next') && sp.get('next')!.startsWith('/') ? sp.get('next')! : '';
  const token = sp.get('token');
  const [step, setStep] = useState<'email' | 'code'>('email'); const [email, setEmail] = useState(''); const [code, setCode] = useState(['', '', '', '', '', '']);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [dev, setDev] = useState<{ code: string; link: string } | null>(null);
  const refs = useRef<(HTMLInputElement | null)[]>([]); const gbtn = useRef<HTMLDivElement>(null);

  const done = async (u: any) => { await refresh(); nav(next || (u?.role === 'admin' ? '/admin' : '/app'), { replace: true }); };

  useEffect(() => { if (user) nav(next || (user.role === 'admin' ? '/admin' : '/app'), { replace: true }); }, [user, nav, next]);
  useEffect(() => { // magic link
    if (!token) return; setBusy(true);
    api('/auth/link', { body: { token } }).then((r) => done(r.user)).catch((e) => { setErr(errMsg(e)); setBusy(false); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  useEffect(() => { // Google Identity Services (only when configured)
    if (!config.google || !gbtn.current) return;
    const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = () => { window.google?.accounts.id.initialize({ client_id: config.google, callback: async (r: any) => { try { setBusy(true); const x = await api('/auth/google', { body: { credential: r.credential } }); await done(x.user); } catch (e) { setErr(errMsg(e)); setBusy(false); } } }); window.google?.accounts.id.renderButton(gbtn.current, { theme: 'filled_black', size: 'large', shape: 'pill', width: 320 }); };
    document.head.appendChild(s); return () => { s.remove(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.google]);

  const request = async (e?: FormEvent) => {
    e?.preventDefault(); setBusy(true); setErr('');
    try { const r = await api('/auth/request', { body: { email } }); setDev(r.dev ?? null); setStep('code'); setTimeout(() => refs.current[0]?.focus(), 50); } catch (x) { setErr(errMsg(x)); } finally { setBusy(false); }
  };
  const verify = async (digits: string[]) => {
    const c = digits.join(''); if (c.length < 6) return; setBusy(true); setErr('');
    try { const r = await api('/auth/verify', { body: { email, code: c } }); await done(r.user); } catch (x) { setErr(errMsg(x)); setCode(['', '', '', '', '', '']); refs.current[0]?.focus(); setBusy(false); }
  };
  const setDigit = (i: number, v: string) => {
    const d = v.replace(/\D/g, ''); const arr = [...code];
    if (d.length > 1) { d.slice(0, 6).split('').forEach((ch, k) => (arr[k] = ch)); setCode(arr); refs.current[Math.min(5, d.length)]?.focus(); verify(arr); return; }
    arr[i] = d; setCode(arr); if (d && i < 5) refs.current[i + 1]?.focus(); if (arr.every(Boolean)) verify(arr);
  };

  return (
    <div className="app">
      <header className="topbar"><Link to="/" className="topbar__brand"><i />Creston</Link></header>
      <main className="page page--narrow" style={{ paddingTop: 'clamp(30px,7vw,90px)' }}>
        <TraceHeading as="h1" id="signin" text="Sign in." variant="single" />
        <Glass className="card glass--lg">
          {token && !err ? <p className="muted">Signing you in…</p> : step === 'email' ? (
            <form className="stack" onSubmit={request}>
              <p className="muted">No password. We’ll email you a one-time code and link.</p>
              {config.google && <><div ref={gbtn} style={{ minHeight: 44 }} /><div className="row muted small"><hr className="hr" style={{ flex: 1 }} />or<hr className="hr" style={{ flex: 1 }} /></div></>}
              <div className="field"><label htmlFor="em">Email address</label><input id="em" className="input" type="email" inputMode="email" autoComplete="email" required placeholder="you@company.com" value={email} onChange={(e) => setEmail(e.target.value)} /></div>
              {err && <p className="err" role="alert">{err}</p>}
              <GlassButton variant="primary" arrow disabled={busy || !email} type="submit">{busy ? 'Sending…' : 'Email me a code'}</GlassButton>
            </form>
          ) : (
            <div className="stack">
              <p className="muted">We sent a 6-digit code to <b style={{ color: 'var(--text)' }}>{email}</b>. It expires in 10 minutes. You can also open the link in the email.</p>
              {dev && <div className="banner" role="note"><b>Development mode</b> — no email provider is configured, so the code is shown here instead of being emailed: <span className="mono" style={{ fontSize: 18 }}>{dev.code}</span><br /><a className="link small" href={dev.link}>or open the magic link</a></div>}
              <div className="otp" role="group" aria-label="One-time code">{code.map((d, i) => (
                <input key={i} ref={(el) => { refs.current[i] = el; }} className="input" inputMode="numeric" autoComplete={i === 0 ? 'one-time-code' : 'off'} maxLength={6} value={d} aria-label={`Digit ${i + 1}`}
                  onChange={(e) => setDigit(i, e.target.value)} onKeyDown={(e) => { if (e.key === 'Backspace' && !code[i] && i > 0) refs.current[i - 1]?.focus(); }} />))}</div>
              {err && <p className="err" role="alert">{err}</p>}
              <div className="row row--between"><button className="link" onClick={() => { setStep('email'); setErr(''); }}>Use a different email</button><button className="link" disabled={busy} onClick={() => request()}>Resend code</button></div>
            </div>
          )}
        </Glass>
        <p className="muted small">New here? Signing in creates your private client account automatically.</p>
      </main>
    </div>
  );
}
