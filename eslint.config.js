const NODE_GLOBALS = {
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  Buffer: 'readonly',
  console: 'readonly',
  crypto: 'readonly',
  fetch: 'readonly',
  Headers: 'readonly',
  performance: 'readonly',
  process: 'readonly',
  Response: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  WebAssembly: 'readonly'
};

const BASE_RULES = {
  'no-empty': ['error', { allowEmptyCatch: false }],
  'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'all' }],
  'no-unused-expressions': ['error', { allowShortCircuit: true, allowTernary: true }],
  eqeqeq: ['error', 'always'],
  'no-var': 'error',
  'prefer-const': 'error',
  'no-undef': 'error',
  'no-unreachable': 'error'
};

export default [
  { ignores: ['node_modules/**', 'dist/**', 'program/**'] },
  {
    files: ['index.js', 'lib/**/*.js', 'cli/**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: NODE_GLOBALS },
    rules: { 'max-lines': ['error', { max: 400, skipBlankLines: false, skipComments: false }], ...BASE_RULES }
  },
  {
    files: ['scripts/**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: NODE_GLOBALS },
    rules: BASE_RULES
  }
];
