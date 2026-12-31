// Writes the OpenAPI document to apps/docs/api/openapi.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../config/env.js';
import { buildOpenApi } from '../openapi/document.js';
import { routes, v2Routes } from '../routes/index.js';

const file = path.join(ROOT_DIR, 'apps/docs/api/openapi.json');
mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(buildOpenApi(routes.filter((r) => r.tag !== 'Development'), { v2Routes }), null, 2)}\n`);
console.log(`Wrote ${routes.length + v2Routes.length} endpoints (${v2Routes.length} protocol v2) to apps/docs/api/openapi.json`);
process.exit(0);
