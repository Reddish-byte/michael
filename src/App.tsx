import { lazy, Suspense } from 'react';
import { Route, Routes, useLocation } from 'react-router-dom';
import { CursorLight } from './components/CursorLight';
import { GlassDefs } from './components/Glass';
import Portfolio from './pages/Portfolio';
const Client = lazy(() => import('./pages/client/ClientApp'));
const Admin = lazy(() => import('./pages/admin/AdminApp'));
const Entry = lazy(() => import('./pages/client/Entry'));
const Auth = lazy(() => import('./pages/client/Auth'));

export function App() {
  const loc = useLocation();
  return (
    <>
      <GlassDefs /><div className="grain" aria-hidden="true" />
      <CursorLight />
      <Suspense fallback={<div className="boot mono muted">Loading…</div>}>
        <Routes location={loc}>
          <Route path="/" element={<Portfolio />} />
          <Route path="/start" element={<Entry />} />
          <Route path="/auth" element={<Auth />} />
          <Route path="/auth/verify" element={<Auth />} />
          <Route path="/app/*" element={<Client />} />
          <Route path="/admin/*" element={<Admin />} />
          <Route path="*" element={<div className="boot">Not found</div>} />
        </Routes>
      </Suspense>
    </>
  );
}
