import { useState } from 'react';
import { Button, Modal } from 'react-bootstrap';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../../services/api.js';
import { useGet } from '../../hooks/useApi.js';
import { useToast } from '../../contexts/ToastContext.jsx';
import { PageHead, Panel } from '../../components/Layout.jsx';
import { Note, QueryView } from '../../components/Feedback.jsx';
import { Check, Field, FormError, useZodForm } from '../../components/Forms.jsx';
import { PlanGrid } from '../../components/Plans.jsx';

const limit = z.string().regex(/^\d*$/, 'Enter a whole number, or leave it empty for unlimited');
const planSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(60), description: z.string().max(300), amount: z.string().regex(/^\d*(\.\d{1,2})?$/, 'Enter a price, or leave it empty for "Custom"'), currency: z.string().trim().length(3, 'Three letters, for example USD'),
  projects: limit, monthlyEvents: limit, retentionDays: limit, membersPerProject: limit, detectionRules: limit, features: z.string(), bulkRecovery: z.boolean(), activityExport: z.boolean(), twoPersonApproval: z.boolean(), multiInstanceCredentials: z.boolean(), isPublic: z.boolean(),
});
const LIMITS = [['projects', 'Projects'], ['monthlyEvents', 'Events per month'], ['retentionDays', 'History (days)'], ['membersPerProject', 'Members per project'], ['detectionRules', 'Detection rules']];
const text = (n) => (n === null || n === undefined ? '' : String(n));

export function AdminPlans() {
  const query = useGet('/admin/plans');
  const [editing, setEditing] = useState(null);
  return (
    <>
      <PageHead title="Plans">Prices and limits. New limits apply immediately to every organization on the plan.</PageHead>
      <Note tone="warn" className="mb-3">No payment provider is connected, so prices are shown but never charged.</Note>
      <QueryView query={query}>{(plans) => <PlanGrid plans={plans} action={(p) => <Button variant="outline" onClick={() => setEditing(p)}>Edit {p.name}</Button>} />}</QueryView>
      {editing && <PlanForm plan={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function PlanForm({ plan, onClose }) {
  const client = useQueryClient();
  const toast = useToast();
  const form = useZodForm(planSchema, {
    name: plan.name, description: plan.description || '', amount: text(plan.price?.amount), currency: plan.price?.currency || 'USD', ...Object.fromEntries(LIMITS.map(([k]) => [k, text(plan.limits[k])])),
    features: plan.features.join('\n'), bulkRecovery: false, activityExport: false, twoPersonApproval: false, multiInstanceCredentials: false, ...plan.capabilities, isPublic: plan.isPublic,
  });
  const save = form.submit(async (v) => {
    const number = (s) => (s === '' ? null : Number(s));
    await api.put(`/admin/plans/${plan.key}`, {
      name: v.name, description: v.description, price: { amount: number(v.amount), currency: v.currency }, limits: Object.fromEntries(LIMITS.map(([k]) => [k, number(v[k])])),
      capabilities: { bulkRecovery: v.bulkRecovery, activityExport: v.activityExport, twoPersonApproval: v.twoPersonApproval, multiInstanceCredentials: v.multiInstanceCredentials }, features: v.features.split('\n').map((s) => s.trim()).filter(Boolean), isPublic: v.isPublic,
    });
    client.invalidateQueries();
    toast.success('The plan was saved');
    onClose();
  });
  return (
    <Modal show onHide={onClose} centered size="lg" aria-labelledby="plan-title"><form noValidate onSubmit={save}>
      <Modal.Header closeButton><Modal.Title id="plan-title" as="h2">Edit {plan.name}</Modal.Title></Modal.Header>
      <Modal.Body className="form-stack"><FormError form={form} />
        <div className="form-grid"><Field form={form} name="name" label="Name" /><Field form={form} name="amount" label="Price per month" inputMode="decimal" hint="Empty means custom." /><Field form={form} name="currency" label="Currency" /></div>
        <Field form={form} name="description" label="Description" />
        <div className="form-grid">{LIMITS.map(([k, l]) => <Field key={k} form={form} name={k} label={l} inputMode="numeric" placeholder="Unlimited" />)}</div>
        <div><div className="form-label">Included features</div><Check form={form} name="bulkRecovery" label="Bulk recovery from incidents" /><Check form={form} name="activityExport" label="Activity export" /><Check form={form} name="twoPersonApproval" label="Two-person approval" /><Check form={form} name="multiInstanceCredentials" label="Multi-instance connector keys" /></div>
        <Field form={form} name="features" label="Feature list on the pricing page" as="textarea" rows={4} hint="One per line. Only list what the plan really includes." />
        <Check form={form} name="isPublic" label="Show this plan to customers" />
      </Modal.Body>
      <Modal.Footer><Button variant="outline" onClick={onClose}>Cancel</Button><Button type="submit" disabled={form.busy}>Save plan</Button></Modal.Footer>
    </form></Modal>
  );
}

export function AdminSettings() {
  const query = useGet('/admin/settings');
  return <><PageHead title="Platform settings" /><QueryView query={query}>{(s) => <SettingsForm settings={s} />}</QueryView></>;
}

function SettingsForm({ settings }) {
  const client = useQueryClient();
  const toast = useToast();
  const form = useZodForm(z.object({ registrationOpen: z.boolean(), announcement: z.string().max(300, 'Use at most 300 characters'), supportEmail: z.literal('').or(z.email('Enter a valid email address')) }), settings);
  return (
    <div style={{ maxWidth: 640 }}><Panel title="Site"><form className="panel-body form-stack" noValidate onSubmit={form.submit(async (v) => { await api.put('/admin/settings', v); form.reset(v); client.invalidateQueries(); toast.success('The settings were saved'); })}>
      <FormError form={form} /><Check form={form} name="registrationOpen" label="Allow new registrations" /><Field form={form} name="announcement" label="Announcement" hint="Shown at the top of the public site. Empty hides it." /><Field form={form} name="supportEmail" type="email" label="Support email address" hint="Contact form messages are also sent here." />
      <div><Button type="submit" disabled={form.busy || !form.formState.isDirty}>Save settings</Button></div>
    </form></Panel></div>
  );
}
