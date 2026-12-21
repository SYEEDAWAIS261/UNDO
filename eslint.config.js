import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  { ignores: ['**/dist/**', '**/node_modules/**', 'playwright-report/**', 'test-results/**'] },
  js.configs.recommended,
  {
    files: ['**/*.{js,jsx}'],
    languageOptions: { ecmaVersion: 2025, sourceType: 'module', globals: globals.node, parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: { 'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }] },
  },
  { files: ['packages/**/*.js'], languageOptions: { sourceType: 'commonjs' } },
  // Node 18 compatibility check: ES2022 syntax only.
  { files: ['**/*.cjs'], languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: globals.node } },
  { files: ['**/*.mjs'], languageOptions: { ecmaVersion: 2025, sourceType: 'module', globals: globals.node } },
  { files: ['packages/**/*.js'], languageOptions: { globals: globals.browser } },
  {
    files: ['apps/web/**/*.{js,jsx}'],
    languageOptions: { globals: { ...globals.browser, process: 'readonly' } },
    plugins: { 'react-hooks': reactHooks },
    rules: { 'react-hooks/rules-of-hooks': 'error', 'react-hooks/exhaustive-deps': 'warn' },
  },
  { files: ['tests/e2e/**/*.js'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
];
