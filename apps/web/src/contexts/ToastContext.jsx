import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import CheckCircle from '@mui/icons-material/CheckCircleOutlined';
import ErrorIcon from '@mui/icons-material/ErrorOutlined';
import Close from '@mui/icons-material/Close';

const ToastContext = createContext(null);
export const useToast = () => useContext(ToastContext);
let nextId = 1;

export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const remove = useCallback((id) => setItems((list) => list.filter((t) => t.id !== id)), []);
  const add = useCallback((text, bad) => {
    const id = nextId++;
    setItems((list) => [...list.slice(-3), { id, text, bad }]);
    setTimeout(() => remove(id), bad ? 9000 : 4500);
  }, [remove]);
  const value = useMemo(() => ({ success: (t) => add(t, false), error: (t) => add(t, true) }), [add]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-zone" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast-item ${t.bad ? 'bad' : ''}`}>
            {t.bad ? <ErrorIcon /> : <CheckCircle />}
            <span>{t.text}</span>
            <button type="button" aria-label="Close message" onClick={() => remove(t.id)}><Close fontSize="small" /></button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
