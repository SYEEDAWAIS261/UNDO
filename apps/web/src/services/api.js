import axios from 'axios';

/** The access token is kept in memory only. A page reload gets a new one from the HttpOnly cookie. */
let accessToken = null;
const HINT = 'undo.signedIn';
/** Remembers only that a session may exist, so visitors do not trigger a refresh request. */
export const sessionHint = {
  get() { try { return localStorage.getItem(HINT) === '1'; } catch { return true; } },
  set(on) { try { if (on) localStorage.setItem(HINT, '1'); else localStorage.removeItem(HINT); } catch { /* storage is optional */ } },
};
let onSessionEnd = () => {};
export const setAccessToken = (token) => { accessToken = token; };
export const setSessionEndHandler = (handler) => { onSessionEnd = handler; };

export class ApiError extends Error {
  constructor({ message, code, status, details }) {
    super(message);
    Object.assign(this, { name: 'ApiError', code, status, details });
  }
}

const http = axios.create({ baseURL: '/api/v1', timeout: 30_000, withCredentials: true, headers: { 'X-Requested-With': 'undo-web' } });

http.interceptors.request.use((config) => {
  if (accessToken) config.headers.Authorization = `Bearer ${accessToken}`;
  return config;
});

/** Requests that expire together share one refresh. */
let refreshing = null;
export function refreshSession() {
  refreshing ||= http.post('/auth/refresh', {}, { skipRefresh: true })
    .then((res) => { accessToken = res.data.data.accessToken; return res.data.data.user; })
    .finally(() => { refreshing = null; });
  return refreshing;
}

http.interceptors.response.use((res) => res, async (error) => {
  const { config, response } = error;
  // A failed download arrives as a Blob that holds the JSON error.
  const payload = response?.data instanceof Blob ? await response.data.text().then(JSON.parse).catch(() => null) : response?.data;
  const body = payload?.error;
  if (response?.status === 401 && body?.code === 'TOKEN_EXPIRED' && !config.skipRefresh && !config.retried) {
    try {
      await refreshSession();
      return await http.request({ ...config, retried: true });
    } catch (e) {
      if (e.status === 401) onSessionEnd();
      throw e;
    }
  }
  if (response?.status === 401 && body?.code === 'SESSION_ENDED' && !config.skipRefresh) onSessionEnd();
  throw new ApiError({
    message: body?.message || (response ? 'The server could not complete this request' : 'The server cannot be reached. Check your connection and try again'),
    code: body?.code || 'NETWORK', status: response?.status, details: body?.details,
  });
});

const unwrap = (res) => res.data;
const clean = (params) => Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v !== '' && v !== null && v !== undefined));

/** Every method resolves to { data, meta }. */
export const api = {
  get: (path, params) => http.get(path, { params: clean(params) }).then(unwrap),
  post: (path, body = {}) => http.post(path, body).then(unwrap),
  patch: (path, body) => http.patch(path, body).then(unwrap),
  put: (path, body) => http.put(path, body).then(unwrap),
  delete: (path, body) => http.delete(path, { data: body ?? {} }).then(unwrap),
  async download(path, params) {
    const res = await http.get(path, { params: clean(params), responseType: 'blob' });
    const name = /filename="([^"]+)"/.exec(res.headers['content-disposition'] || '')?.[1] || 'export.csv';
    const url = URL.createObjectURL(res.data);
    Object.assign(document.createElement('a'), { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};
