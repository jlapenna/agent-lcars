import nx from '@nx/eslint-plugin';

import baseConfig, { librarySource } from '../../eslint.config.mjs';

export default [
  ...baseConfig,
  librarySource,
  ...nx.configs['flat/react-typescript'],
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    // Override or add rules here
    rules: {},
  },
];
