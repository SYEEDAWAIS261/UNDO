import CheckCircle from '@mui/icons-material/CheckCircleOutlined';
import Schedule from '@mui/icons-material/ScheduleOutlined';
import Cancel from '@mui/icons-material/CancelOutlined';
import Warning from '@mui/icons-material/WarningAmberOutlined';
import ErrorIcon from '@mui/icons-material/ErrorOutlined';
import Sync from '@mui/icons-material/SyncOutlined';
import Block from '@mui/icons-material/BlockOutlined';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import PriorityHigh from '@mui/icons-material/PriorityHigh';
import Visibility from '@mui/icons-material/VisibilityOutlined';

const g = (Icon, label) => ['good', Icon, label];
const w = (Icon, label) => ['warn', Icon, label];
const b = (Icon, label) => ['bad', Icon, label];
const i = (Icon, label) => ['info', Icon, label];
const n = (Icon, label) => ['', Icon, label];

const MAP = {
  event: { PENDING: w(Schedule, 'Not confirmed'), COMMITTED: g(CheckCircle, 'Committed'), FAILED: b(ErrorIcon, 'Write failed'), CANCELLED: n(Cancel, 'Cancelled') },
  recovery: {
    PENDING_APPROVAL: w(Schedule, 'Waiting for approval'), QUEUED: i(Sync, 'Waiting for your app'), EXECUTING: i(Sync, 'Restoring'), SUCCEEDED: g(CheckCircle, 'Restored'),
    FAILED: b(ErrorIcon, 'Failed'), CONFLICT: b(Warning, 'Conflict'), CANCELLED: n(Cancel, 'Cancelled'), EXPIRED: n(Schedule, 'Expired'),
  },
  incident: { open: b(ErrorIcon, 'Open'), acknowledged: w(Visibility, 'Acknowledged'), investigating: w(Sync, 'Investigating'), resolved: g(CheckCircle, 'Resolved'), dismissed: n(Cancel, 'Dismissed') },
  severity: { critical: b(PriorityHigh, 'Critical'), high: b(Warning, 'High'), medium: w(Warning, 'Medium'), low: n(RadioButtonUnchecked, 'Low') },
  connection: { connected: g(CheckCircle, 'Connected'), waiting: n(RadioButtonUnchecked, 'Not connected yet'), idle: w(Schedule, 'No recent contact') },
  credential: { active: g(CheckCircle, 'Active'), expired: n(Schedule, 'Expired'), revoked: n(Block, 'Revoked') },
  account: { active: g(CheckCircle, 'Active'), suspended: b(Block, 'Suspended') },
  twoFactor: { on: g(CheckCircle, 'On'), off: w(Warning, 'Off') },
  job: { queued: n(Schedule, 'Waiting'), running: i(Sync, 'Running'), succeeded: g(CheckCircle, 'Done'), dead: b(ErrorIcon, 'Failed') },
};

export function Status({ type, value }) {
  const [tone, Icon, label] = MAP[type][value] || ['', RadioButtonUnchecked, value];
  return <span className={`status ${tone}`}><Icon aria-hidden="true" />{label}</span>;
}

export const DemoChip = ({ show = true }) => (show ? <span className="chip example">Example data</span> : null);
export const recoveryStatusLabel = (s) => MAP.recovery[s]?.[2] || s;
