import { FormEvent, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GlassButton, GlassLink } from './Glass';
import { LazyMount } from './LazyMount';
import { TierMark } from './TierMark';
import TrueFocus from './reactbits/TrueFocus.jsx';
import { MEMBERSHIP, type Tier, type TierId } from '../config/membership';
import { CURRENCIES, type Currency, detectCurrency, formatPrice, loadRates, type Rates, saveCurrency } from '../lib/currency';
import { formatNaira, getPlans, joinWaitlist, type Plans, startCheckout } from '../lib/membershipService';
import { useAuth } from '../lib/auth';
import { errMsg } from './ui';
import { useIsMobile, useMedia } from '../lib/env';

/** Where each tier's icon rests on the dot → C morph, and where it goes on hover (one step further). */
const MARK: Record<TierId, [number, number]> = { dot: [0, 0.5], arc: [0.5, 1], crest: [1, 1] };
/** Below 768 px the cards stack. LaserFlow is switched off there (set true to aim the beam at the stacked Crest card). */
const LASER_ON_MOBILE = false;
const LaserFlow = lazy(() => import('./reactbits/LaserFlow.jsx'));

function TierCard({ tier, price, approx, billed, cardRef }: { tier: Tier; price: string; approx?: string; billed: boolean; cardRef?: React.Ref<HTMLElement> }) {
  const [active, setActive] = useState(false); const { user } = useAuth(); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const join = async () => {
    setBusy(true); setError('');
    try {
      const r = await startCheckout(tier.id, !!user);
      if (r.kind === 'unavailable') setError('Checkout couldn’t be started right now. Please try again shortly.');
      if (r.kind === 'waitlist' || r.kind === 'unavailable') setBusy(false); // a redirect leaves the page busy
    } catch (e) { setError(errMsg(e)); setBusy(false); }
  };
  const [k, hk] = MARK[tier.id];
  return (
    <article ref={cardRef} className={`tier glass glass--lg${tier.featured ? ' tier--featured' : ''}`} aria-labelledby={`tier-${tier.id}`}
      onPointerEnter={() => setActive(true)} onPointerLeave={() => setActive(false)} onFocus={() => setActive(true)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setActive(false); }}>
      <div className="tier__head">
        <TierMark k={k} activeK={hk} active={active} />
        {tier.featured && <span className="tier__badge mono">Most complete</span>}
      </div>
      <h3 id={`tier-${tier.id}`} className="tier__name">{tier.name}</h3>
      <p className="tier__tagline muted">{tier.tagline}</p>
      <p className="tier__price"><span className="tier__amount">{price}</span>{tier.priceUSD > 0 && <span className="muted"> /month</span>}</p>
      {approx && <p className="tiny muted tier__approx">≈ {approx} a month</p>}
      <p className="tier__tokens"><strong>{tier.changeTokensPerMonth}</strong><span>change tokens a month</span></p>
      <ul className="tier__perks">{tier.perks.map((p) => <li key={p}>{p}</li>)}</ul>
      <div className="tier__cta">
        {tier.id === 'dot'
          ? <GlassLink to="/start" arrow>Start a project</GlassLink>
          : <GlassButton variant={tier.featured ? 'primary' : undefined} disabled={busy} onClick={join}>{busy ? 'Opening checkout…' : billed ? `Subscribe to ${tier.name}` : `Join ${tier.name}`}</GlassButton>}
      </div>
      {error && <p className="tiny" role="alert" style={{ color: 'var(--bad)' }}>{error}</p>}
    </article>
  );
}

/** Arc / Crest sign-up while billing is not live. Opened by startCheckout() through a window event. */
function WaitlistDialog() {
  const ref = useRef<HTMLDialogElement>(null); const { user } = useAuth();
  const [tier, setTier] = useState<'arc' | 'crest'>('arc'); const [state, setState] = useState<'form' | 'busy' | 'done'>('form'); const [error, setError] = useState('');
  useEffect(() => {
    const open = (e: Event) => {
      const t = (e as CustomEvent).detail?.tier; if (t !== 'arc' && t !== 'crest') return;
      setTier(t); setState('form'); setError('');
      const d = ref.current; if (!d || d.open) return;
      if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
      window.dispatchEvent(new Event('modal:open'));
    };
    addEventListener('membership:waitlist', open); return () => removeEventListener('membership:waitlist', open);
  }, []);
  const close = () => ref.current?.close();
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault(); const f = new FormData(e.currentTarget); setState('busy'); setError('');
    try { await joinWaitlist(tier, String(f.get('email') ?? ''), String(f.get('name') ?? '')); setState('done'); }
    catch (err) { setError(errMsg(err)); setState('form'); }
  };
  const name = tier === 'arc' ? 'Arc' : 'Crest';
  return (
    <dialog ref={ref} className="waitlist glass glass--lg glass--deep" aria-labelledby="waitlist-title" onClose={() => window.dispatchEvent(new Event('modal:close'))}
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="waitlist__body">
        <h3 id="waitlist-title">Join {name}</h3>
        {state === 'done' ? (<>
          <p>You’re on the {name} list. Creston will email you before memberships open, with the price in naira (NGN). Nothing has been charged.</p>
          <GlassButton variant="primary" onClick={close} autoFocus>Done</GlassButton>
        </>) : (
          <form onSubmit={submit} className="stack">
            <p className="muted small">Memberships aren’t open for payment yet. Leave your details and Creston will contact you first. Nothing is charged today.</p>
            {user ? <p className="small">We’ll use <b>{user.email}</b>.</p> : (<>
              <div className="field"><label htmlFor="wl-email">Email</label><input id="wl-email" className="input" name="email" type="email" required autoComplete="email" autoFocus /></div>
              <div className="field"><label htmlFor="wl-name">Name (optional)</label><input id="wl-name" className="input" name="name" autoComplete="name" maxLength={120} /></div>
            </>)}
            {error && <p className="small" role="alert" style={{ color: 'var(--bad)' }}>{error}</p>}
            <div className="row">
              <GlassButton type="submit" variant="primary" disabled={state === 'busy'} autoFocus={!!user}>{state === 'busy' ? 'Sending…' : `Join the ${name} waitlist`}</GlassButton>
              <button type="button" className="btn" onClick={close}>Cancel</button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}

export function Membership() {
  const mobile = useIsMobile(); const narrow = useMedia('(max-width: 767px)'); // cards stack below 768 px
  const [currency, setCurrency] = useState<Currency>(() => detectCurrency());
  const [rates, setRates] = useState<Rates | null>(null);
  const [plans, setPlans] = useState<Plans | null>(null);
  useEffect(() => { let on = true; loadRates().then((r) => on && setRates(r)); getPlans().then((p) => on && setPlans(p)); return () => { on = false; }; }, []);
  // Subscription mode: the price IS the Paystack plan's naira amount; other currencies are shown only as an approximation.
  const billed = plans?.billing === 'subscription' && plans.available;
  const planFor = (id: TierId) => (billed ? plans!.plans.find((p) => p.tier === id) : undefined);
  const approxOf = (kobo: number) => {
    if (currency === 'NGN' || !rates?.NGN) return undefined;
    const r = formatPrice(kobo / 100 / rates.NGN, currency, rates); return r.currency === currency ? r.text : undefined;
  };
  const pick = (c: Currency) => { setCurrency(c); saveCurrency(c); };
  const shown = (usd: number) => formatPrice(usd, currency, rates);
  const fellBack = currency !== 'USD' && !rates?.[currency];

  // LaserFlow lands on the Crest card: keep the beam centred on it as the layout changes.
  const area = useRef<HTMLDivElement>(null); const crest = useRef<HTMLElement>(null); const [beam, setBeam] = useState(0.83);
  const measure = useCallback(() => {
    const a = area.current?.getBoundingClientRect(), c = crest.current?.getBoundingClientRect(); if (!a || !c || !a.width) return;
    setBeam(Math.min(1, Math.max(0, (c.left + c.width / 2 - a.left) / a.width)));
  }, []);
  useLayoutEffect(() => {
    measure(); const ro = new ResizeObserver(measure);
    if (area.current) ro.observe(area.current); if (crest.current) ro.observe(crest.current);
    return () => ro.disconnect();
  }, [measure]);
  const laser = !narrow || LASER_ON_MOBILE;

  return (
    <section className="sec membership" id="membership" aria-labelledby="membership-title">
      <div className="membership__laser" ref={area} aria-hidden="true">
        {laser && <LazyMount className="membership__laserMount" margin="150px">
          <Suspense fallback={null}><LaserFlow surfaceRef={crest} beamPosition={beam} color="#dcc9a1" intensity={1.6} fog={0.2} dust={1.2} dpr={mobile ? 1 : 1.5} /></Suspense>
        </LazyMount>}
      </div>
      <div className="wrap membership__inner">
        <p className="eyebrow">Membership</p>
        <h2 id="membership-title" className="membership__title">
          <span className="sr-only">Dot. Arc. Crest.</span>
          <span aria-hidden="true"><TrueFocus sentence="Dot. Arc. Crest." focusStyle="brackets" borderColor="#dcc9a1" blurAmount={4} animationDuration={0.5} pauseBetweenAnimations={1.2} /></span>
        </h2>
        <p className="membership__lead muted">Every Creston site starts as a dot. Membership keeps it growing: change tokens for the small things, and priority when it matters.</p>
        {!billed && <div className="membership__currency">
          <label htmlFor="currency" className="label">Prices in</label>
          <select id="currency" className="select input--sm" value={currency} onChange={(e) => pick(e.target.value as Currency)}>
            {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>}
        <div className="tiers">
          {MEMBERSHIP.tiers.map((t) => { const p = planFor(t.id); return <TierCard key={t.id} tier={t} billed={billed} price={p ? formatNaira(p.amount_kobo) : shown(t.priceUSD).text} approx={p ? approxOf(p.amount_kobo) : undefined} cardRef={t.id === 'crest' ? crest : undefined} />; })}
        </div>
        {billed ? <p className="membership__note tiny muted">
          Billed monthly in naira (NGN) through Paystack and renewed automatically each month. Cancel any time from your portal: you keep everything you’ve paid for until the end of that month.
          {plans?.test_mode ? ' Test mode: no real money is taken.' : ''}
        </p> : <p className="membership__note tiny muted">
          {fellBack ? 'Live exchange rates are unavailable right now, so prices are shown in US dollars. ' : 'Shown in your chosen currency, converted from US dollars. '}
          Memberships aren’t billed yet: joining puts you on the waitlist, and Creston confirms the price in naira (NGN) before anything is charged.
        </p>}
        <details className="fold token-explainer glass">
          <summary>What’s a change token?</summary>
          <p>{MEMBERSHIP.changeToken.definition}</p>
          <p className="muted">{MEMBERSHIP.changeToken.notCovered}</p>
          <p className="muted small">Using a token is always your choice when you request a change in your portal. If a request turns out to be new work, Creston quotes it instead and the token comes back to you.</p>
        </details>
      </div>
      <WaitlistDialog />
    </section>
  );
}
