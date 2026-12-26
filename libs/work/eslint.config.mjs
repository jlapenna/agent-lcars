import * as jsoncParser from 'jsonc-eslint-parser';

import baseConfig, { librarySource } from '../../eslint.config.mjs';

export default [
  ...baseConfig,
  librarySource,
  {
    files: ['**/*.json'],
    rules: {
      '@nx/dependency-checks': 'off',
    },
    languageOptions: {
      parser: jsoncParser,
    },
  },
];
