import { lazy, Suspense } from 'react';
import { Route, Routes, useLocation } from 'react-router-dom';
import { CursorLight } from './components/CursorLight';
import { Entrance } from './components/CrestonLoader/Entrance';
import CrestonLoader from './components/CrestonLoader/CrestonLoader.jsx';
const Portfolio = lazy(() => import('./pages/Portfolio')); // landing-only code stays out of the portal and sign-in pages
const Client = lazy(() => import('./pages/client/ClientApp'));
const Admin = lazy(() => import('./pages/admin/AdminApp'));
const Entry = lazy(() => import('./pages/client/Entry'));
const Auth = lazy(() => import('./pages/client/Auth'));

export function App() {
  const loc = useLocation();
  return (
    <>
      <CursorLight />
      <Entrance>
        <Suspense fallback={<CrestonLoader size={48} color="#fff3dc" background="#050506" label="Loading" />}>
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
      </Entrance>
    </>
  );
}
