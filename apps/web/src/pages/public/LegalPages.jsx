import { Link } from 'react-router-dom';
import { useTitle } from '../../components/Layout.jsx';
import { Note } from '../../components/Feedback.jsx';

function Legal({ title, sections }) {
  useTitle(title);
  return (
    <div className="simple-page"><div className="wrap"><div className="prose"><h1>{title}</h1>
      <Note tone="warn" className="mb-4">Draft for the operator of this installation. It describes how the software behaves. Have a lawyer complete and review it before you offer the service to customers.</Note>
      {sections.map(([h, ...p]) => <section key={h}><h2>{h}</h2>{p.map((x, i) => <p key={i}>{x}</p>)}</section>)}
    </div></div></div>
  );
}

export const Privacy = () => (
  <Legal title="Privacy policy" sections={[
    ['What we store about you', 'Your name, email address, a one-way hash of your password, your preferences, and the browser type and IP address of your sessions.', 'Security events such as sign-ins, with their IP address, for 400 days.'],
    ['What your application sends', 'The changes your application reports: field names, values before and after, the identifiers and names of the people or systems behind them, and any metadata you add. You decide what is sent.', 'Field names that indicate passwords, tokens, API keys, secrets or card data are removed automatically. You can exclude more fields in the project settings or in the SDK.'],
    ['How it is used', 'To show history, detect unusual volume with the rules you set, and carry out the restores you approve. It is not used for advertising.'],
    ['Who can see it', 'The members of your project and the administrators of your organization. Platform administrators see names, counts and system state, not the content of your history. Their access is logged.'],
    ['How long it is kept', 'History is deleted after the number of days set for the project. Deleted projects are removed permanently after 30 days. Email records are kept for 14 days and webhook logs for 90 days. Backups made by the operator may keep data longer.'],
    ['Cookies', 'One cookie keeps you signed in. There are no tracking or advertising cookies.'],
    ['Your choices', <>You can change your details, export activity, delete projects and delete your account in the dashboard. For anything else, use the <Link to="/contact">contact page</Link>.</>],
  ]} />
);

export const Terms = () => (
  <Legal title="Terms of service" sections={[
    ['The service', 'UNDO records the changes that connected applications report, shows their history, and sends approved restore instructions back to those applications.'],
    ['What it is not', 'UNDO is not a backup. It can restore only what was reported, within the retention period, and only if the connected application accepts and applies the instruction. Keep independent backups of your databases.'],
    ['Your responsibilities', 'Keep your secret keys on your servers. Check that you are allowed to send the data you send. Do not send passwords, payment card data or other prohibited secrets. Test your restore handlers before you rely on them.'],
    ['Restores', 'A person with the right role approves each restore, unless a project owner allows API keys to approve. You are responsible for the restores your team approves and for how your application applies them.'],
    ['Fair use', 'Do not try to access other customers\' data, disturb the service, or use it for unlawful purposes. Accounts and projects that do may be suspended.'],
    ['Plans and limits', 'Each plan has limits for projects, events and retention. When the monthly event limit is reached, new changes are refused. Online payments are not active.'],
    ['Ending the service', 'You can delete your projects and your account at any time.'],
    ['To be completed by the operator', 'Company name and address, governing law, liability, payment terms, support and availability commitments.'],
  ]} />
);
