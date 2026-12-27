import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

const config = [
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@next/next/no-img-element': 'off', // authenticated, same-origin binary endpoints
    },
  },
  { ignores: ['.next*/**', 'node_modules/**', 'public/**', 'next-env.d.ts'] },
];
export default config;
