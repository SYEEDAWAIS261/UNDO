import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, refreshSession, sessionHint, setAccessToken, setSessionEndHandler } from '../services/api.js';

const AuthContext = createContext(null);
export const useAuth = () => useContext(AuthContext);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [ready, setReady] = useState(false);
  const client = useQueryClient();

  const clear = useCallback(() => { sessionHint.set(false); setAccessToken(null); setUser(null); client.clear(); }, [client]);

  useEffect(() => {
    setSessionEndHandler(clear);
    if (!sessionHint.get()) { setReady(true); return; }
    refreshSession().then(setUser, (error) => { if (error.status === 401) sessionHint.set(false); }).finally(() => setReady(true));
  }, [clear]);

  const value = useMemo(() => ({
    user, ready, setUser,
    async login(credentials) {
      const { data } = await api.post('/auth/login', credentials);
      client.clear();
      setAccessToken(data.accessToken);
      sessionHint.set(true);
      setUser(data.user);
      return data.user;
    },
    async logout() { await api.post('/auth/logout').catch(() => {}); clear(); },
    async reload() { setUser((await api.get('/me')).data); },
    clear,
  }), [user, ready, client, clear]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
