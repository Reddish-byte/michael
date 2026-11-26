import { createContext, ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { api } from './api';

export type User = { id: string; email: string; name: string | null; role: 'client' | 'admin' };
type Ctx = { user: User | null; profile: any; loading: boolean; config: { google: string | null; mockPayments: boolean }; refresh: () => Promise<void>; logout: () => Promise<void> };
const AuthCtx = createContext<Ctx>({ user: null, profile: null, loading: true, config: { google: null, mockPayments: false }, refresh: async () => {}, logout: async () => {} });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ user: User | null; profile: any; loading: boolean; config: Ctx['config'] }>({ user: null, profile: null, loading: true, config: { google: null, mockPayments: false } });
  const refresh = useCallback(async () => {
    try { const r = await api('/me'); setState({ user: r.user, profile: r.profile ?? null, loading: false, config: r.config }); } catch { setState((s) => ({ ...s, loading: false })); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  const logout = useCallback(async () => { await api('/auth/logout', { method: 'POST' }); setState((s) => ({ ...s, user: null, profile: null })); }, []);
  return <AuthCtx.Provider value={{ ...state, refresh, logout }}>{children}</AuthCtx.Provider>;
}
export const useAuth = () => useContext(AuthCtx);
