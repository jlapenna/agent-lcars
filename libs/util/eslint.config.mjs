import baseConfig, { librarySource } from '../../eslint.config.mjs';

export default [
  ...baseConfig,
  librarySource,
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      '@nx/dependency-checks': 'off',
    },
  },
];
