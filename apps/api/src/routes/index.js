import { authRoutes } from './auth.routes.js';
import { projectRoutes } from './project.routes.js';
import { historyRoutes } from './history.routes.js';
import { accountRoutes } from './account.routes.js';
import { adminRoutes } from './admin.routes.js';
import { connectorRoutes, connectorV2Routes } from './connector.routes.js';

export const routes = [...authRoutes, ...projectRoutes, ...historyRoutes, ...accountRoutes, ...adminRoutes, ...connectorRoutes];
/** Protocol v2, mounted under /api/v2 with its own raw-body parser (app.js). */
export const v2Routes = [...connectorV2Routes];
