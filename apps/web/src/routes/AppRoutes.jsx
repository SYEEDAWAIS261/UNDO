import { lazy, Suspense } from 'react';
import { Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext.jsx';
import { Loading, Empty } from '../components/Feedback.jsx';
import PublicLayout from '../layouts/PublicLayout.jsx';
import Home from '../pages/public/Home.jsx';

// The dashboard, the admin console and the documentation are loaded when they are opened.
const AppLayout = lazy(() => import('../layouts/AppLayout.jsx'));
const AdminLayout = lazy(() => import('../layouts/AdminLayout.jsx'));
const Docs = lazy(() => import('../pages/public/Docs.jsx'));
const page = (load, name) => lazy(() => load().then((m) => ({ default: m[name] })));

const info = () => import('../pages/public/InfoPages.jsx');
const legal = () => import('../pages/public/LegalPages.jsx');
const auth = () => import('../pages/auth/AuthPages.jsx');
const admin = () => import('../pages/admin/AdminPages.jsx');
const adminMore = () => import('../pages/admin/AdminSettings.jsx');
const Features = page(info, 'Features'); const HowItWorks = page(info, 'HowItWorks'); const Developers = page(info, 'Developers'); const Pricing = page(info, 'Pricing'); const Contact = page(info, 'Contact');
const Privacy = page(legal, 'Privacy'); const Terms = page(legal, 'Terms');
const Login = page(auth, 'Login'); const Register = page(auth, 'Register'); const ForgotPassword = page(auth, 'ForgotPassword'); const ResetPassword = page(auth, 'ResetPassword'); const VerifyEmail = page(auth, 'VerifyEmail'); const AcceptInvitation = page(auth, 'AcceptInvitation'); const DevOutbox = page(auth, 'DevOutbox');
const Dashboard = lazy(() => import('../pages/app/Dashboard.jsx'));
const Activity = lazy(() => import('../pages/app/Activity.jsx'));
const EventDetail = lazy(() => import('../pages/app/EventDetail.jsx'));
const RecordHistory = lazy(() => import('../pages/app/RecordHistory.jsx'));
const RecoveryCenter = lazy(() => import('../pages/app/RecoveryCenter.jsx'));
const RestorePreview = lazy(() => import('../pages/app/RestorePreview.jsx'));
const RestoreResult = lazy(() => import('../pages/app/RestoreResult.jsx'));
const Incidents = lazy(() => import('../pages/app/Incidents.jsx'));
const IncidentDetail = lazy(() => import('../pages/app/IncidentDetail.jsx'));
const Analytics = lazy(() => import('../pages/app/Analytics.jsx'));
const org = () => import('../pages/app/OrganizationPages.jsx');
const Usage = page(org, 'Usage'); const Team = page(org, 'Team'); const Billing = page(org, 'Billing');
const account = () => import('../pages/app/AccountPages.jsx');
const Profile = page(account, 'Profile'); const Security = page(account, 'Security'); const NotificationsPage = page(account, 'NotificationsPage');
const Projects = lazy(() => import('../pages/project/Projects.jsx'));
const CreateProject = lazy(() => import('../pages/project/CreateProject.jsx'));
const ProjectLayout = lazy(() => import('../pages/project/ProjectLayout.jsx'));
const ProjectOverview = lazy(() => import('../pages/project/ProjectOverview.jsx'));
const Credentials = lazy(() => import('../pages/project/Credentials.jsx'));
const Integrations = lazy(() => import('../pages/project/Integrations.jsx'));
const Rules = lazy(() => import('../pages/project/Rules.jsx'));
const Members = lazy(() => import('../pages/project/Members.jsx'));
const ProjectSettings = lazy(() => import('../pages/project/ProjectSettings.jsx'));
const AdminOverview = page(admin, 'AdminOverview'); const AdminUsers = page(admin, 'AdminUsers'); const AdminProjects = page(admin, 'AdminProjects'); const AdminJobs = page(admin, 'AdminJobs'); const AdminAudit = page(admin, 'AdminAudit'); const AdminMessages = page(admin, 'AdminMessages');
const AdminPlans = page(adminMore, 'AdminPlans'); const AdminSettings = page(adminMore, 'AdminSettings');

const Wait = () => <div style={{ maxWidth: 900, padding: 24 }}><Loading rows={6} /></div>;

function RequireAuth({ admin: needsAdmin }) {
  const { user, ready } = useAuth();
  const location = useLocation();
  if (!ready) return <Wait />;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  if (needsAdmin && user.platformRole !== 'admin') return <NotFound />;
  return <Suspense fallback={<Wait />}><Outlet /></Suspense>;
}

const NotFound = () => <div style={{ padding: '80px 0' }}><Empty title="This page does not exist" actions={<Link className="btn btn-primary" to="/">Go to the start page</Link>}>The link may be old, or you may not have access to it.</Empty></div>;

export function AppRoutes() {
  return (
    <Suspense fallback={<Wait />}>
      <Routes>
        <Route element={<PublicLayout />}>
          <Route index element={<Home />} />
          <Route path="features" element={<Features />} />
          <Route path="how-it-works" element={<HowItWorks />} />
          <Route path="developers" element={<Developers />} />
          <Route path="docs/:slug?" element={<Docs />} />
          <Route path="pricing" element={<Pricing />} />
          <Route path="contact" element={<Contact />} />
          <Route path="privacy" element={<Privacy />} />
          <Route path="terms" element={<Terms />} />
          <Route path="dev/outbox" element={<DevOutbox />} />
          <Route path="*" element={<NotFound />} />
        </Route>
        <Route path="login" element={<Login />} />
        <Route path="register" element={<Register />} />
        <Route path="forgot-password" element={<ForgotPassword />} />
        <Route path="reset-password" element={<ResetPassword />} />
        <Route path="verify-email" element={<VerifyEmail />} />

        <Route element={<RequireAuth />}>
          <Route path="invitations" element={<AcceptInvitation />} />
          <Route path="app" element={<AppLayout />}>
            <Route index element={<Dashboard />} />
            <Route path="activity" element={<Activity />} />
            <Route path="events/:id" element={<EventDetail />} />
            <Route path="records/:projectId/:resource/:resourceId" element={<RecordHistory />} />
            <Route path="recovery" element={<RecoveryCenter />} />
            <Route path="recovery/new" element={<RestorePreview />} />
            <Route path="recovery/:id" element={<RestoreResult />} />
            <Route path="incidents" element={<Incidents />} />
            <Route path="incidents/:id" element={<IncidentDetail />} />
            <Route path="analytics" element={<Analytics />} />
            <Route path="usage" element={<Usage />} />
            <Route path="team" element={<Team />} />
            <Route path="billing" element={<Billing />} />
            <Route path="profile" element={<Profile />} />
            <Route path="security" element={<Security />} />
            <Route path="notifications" element={<NotificationsPage />} />
            <Route path="projects" element={<Projects />} />
            <Route path="projects/new" element={<CreateProject />} />
            <Route path="projects/:id" element={<ProjectLayout />}>
              <Route index element={<ProjectOverview />} />
              <Route path="credentials" element={<Credentials />} />
              <Route path="integrations" element={<Integrations />} />
              <Route path="rules" element={<Rules />} />
              <Route path="team" element={<Members />} />
              <Route path="settings" element={<ProjectSettings />} />
            </Route>
            <Route path="*" element={<NotFound />} />
          </Route>
        </Route>

        <Route element={<RequireAuth admin />}>
          <Route path="admin" element={<AdminLayout />}>
            <Route index element={<AdminOverview />} />
            <Route path="users" element={<AdminUsers />} />
            <Route path="projects" element={<AdminProjects />} />
            <Route path="jobs" element={<AdminJobs />} />
            <Route path="plans" element={<AdminPlans />} />
            <Route path="audit" element={<AdminAudit />} />
            <Route path="messages" element={<AdminMessages />} />
            <Route path="settings" element={<AdminSettings />} />
          </Route>
        </Route>
      </Routes>
    </Suspense>
  );
}
