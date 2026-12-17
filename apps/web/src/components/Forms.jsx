import { useId, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import Visibility from '@mui/icons-material/VisibilityOutlined';
import VisibilityOff from '@mui/icons-material/VisibilityOffOutlined';
import { z } from 'zod';
import { Note } from './Feedback.jsx';

/**
 * react-hook-form with a Zod schema. Errors the server reports for a field appear next to that
 * field; any other server error appears above the form.
 */
export function useZodForm(schema, defaultValues, options = {}) {
  const form = useForm({ resolver: zodResolver(schema), defaultValues, ...options });
  const submit = (action) => form.handleSubmit(async (values) => {
    try {
      await action(values);
    } catch (error) {
      const fields = (error.details || []).filter?.((d) => d.field && d.field in (form.getValues() || {})) || [];
      fields.forEach((d) => form.setError(d.field, { message: d.message }));
      if (!fields.length) form.setError('root', { message: error.message });
    }
  });
  return { ...form, submit, busy: form.formState.isSubmitting, errors: form.formState.errors };
}

export const FormError = ({ form }) => (form.errors.root ? <Note tone="bad">{form.errors.root.message}</Note> : null);

export function Field({ form, name, label, hint, as = 'input', children, type = 'text', numeric, ...props }) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const error = form.errors[name];
  const Tag = as;
  const isPassword = type === 'password';
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;
  return (
    <div>
      <label className="form-label" htmlFor={id}>{label}</label>
      <div style={{ position: 'relative' }}>
        <Tag
          id={id} className={`${as === 'select' ? 'form-select' : 'form-control'} ${error ? 'is-invalid' : ''}`} aria-invalid={Boolean(error)} aria-describedby={describedBy}
          {...(as === 'input' ? { type: isPassword && shown ? 'text' : type } : {})} {...(isPassword ? { style: { paddingRight: 44, backgroundImage: 'none' } } : {})}
          {...form.register(name, numeric ? { setValueAs: (v) => (v === '' || v === null ? undefined : Number(v)) } : undefined)} {...props}
        >{children}</Tag>
        {isPassword && (
          <button type="button" className="icon-btn" style={{ position: 'absolute', right: 1, top: 1 }} aria-label={shown ? 'Hide password' : 'Show password'} onClick={() => setShown(!shown)}>
            {shown ? <VisibilityOff /> : <Visibility />}
          </button>
        )}
      </div>
      {error && <div id={`${id}-error`} className="invalid-feedback">{error.message}</div>}
      {hint && <div id={`${id}-hint`} className="form-text">{hint}</div>}
    </div>
  );
}

export function Check({ form, name, label, hint }) {
  const id = useId();
  const error = form.errors[name];
  return (
    <div className="form-check">
      <input id={id} type="checkbox" className={`form-check-input ${error ? 'is-invalid' : ''}`} {...form.register(name)} />
      <label className="form-check-label" htmlFor={id}>{label}</label>
      {hint && <div className="form-text mt-0">{hint}</div>}
      {error && <div className="invalid-feedback">{error.message}</div>}
    </div>
  );
}

/** The same rules the server applies. */
export const rules = {
  name: z.string().trim().min(1, 'Enter a name').max(100),
  email: z.string().trim().pipe(z.email('Enter a valid email address')),
  password: z.string().min(10, 'Use at least 10 characters').max(72, 'Use at most 72 characters')
    .refine((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p), 'Include a lowercase letter, an uppercase letter and a number'),
};
export const PASSWORD_HINT = 'At least 10 characters, with upper and lower case letters and a number.';
