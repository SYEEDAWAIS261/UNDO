import { authRoutes } from './auth.routes.js';
import { projectRoutes } from './project.routes.js';
import { historyRoutes } from './history.routes.js';
import { accountRoutes } from './account.routes.js';
import { adminRoutes } from './admin.routes.js';

export const routes = [...authRoutes, ...projectRoutes, ...historyRoutes, ...accountRoutes, ...adminRoutes];
