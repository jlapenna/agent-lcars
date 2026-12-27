import eslintReact from '@eslint-react/eslint-plugin';
import nx from '@nx/eslint-plugin';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';

import baseConfig from '../../eslint.config.mjs';

export default [
  eslintReact.configs.jsx,
  ...nx.configs['flat/react-typescript'],
  ...baseConfig,
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    files: ['**/*.tsx'],
    plugins: { 'jsx-a11y': jsxA11y },
    settings: { react: { version: 'detect' } },
    rules: { ...jsxA11y.configs.recommended.rules },
  },
  {
    // Each renderer loads on its own, so opening a picture does not download
    // the 3D, PDF and table libraries.
    files: ['src/surfaces.ts', 'src/renderers/model-view.ts'],
    rules: { 'no-restricted-syntax': 'off' },
  },
  { ignores: ['dist/**', 'test-output/**'] },
];
