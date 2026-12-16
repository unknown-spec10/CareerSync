import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';

export default [
  {
    ignores: ['dist/**'],
  },
  {
    files: ['**/*.{js,jsx}'],
    ...js.configs.recommended,
  },
  {
    files: ['**/*.{js,jsx}'],
    ...react.configs.flat.recommended,
  },
  {
    files: ['**/*.{js,jsx}'],
    ...react.configs.flat['jsx-runtime'],
  },
  {
    files: ['**/*.{js,jsx}'],
    ...reactHooks.configs['recommended-latest'],
  },
  {
    files: ['**/*.{js,jsx}'],
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.es2020,
      },
    },
    settings: {
      react: {
        version: 'detect',
      },
    },
    plugins: {
      'react-refresh': reactRefresh,
    },
    rules: {
      'no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
      }],
      'no-undef': 'error',
      'no-useless-escape': 'off',
      'react/react-in-jsx-scope': 'off',
      'react/no-unescaped-entities': 'off',
      'no-empty': 'off',
      'no-extra-semi': 'off',
      'react/jsx-no-target-blank': 'off',
      'react-refresh/only-export-components': 'off',
      'react/prop-types': 'off',
      'no-constant-condition': 'off',
      'react/jsx-no-undef': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // Newly shipped HTML attribute for native dialog light dismiss. React 18
      // forwards unknown lowercase attributes as-is; ESLint's DOM property list
      // simply lags behind the platform.
      'react/no-unknown-property': ['error', { ignore: ['closedby'] }],
      // Theme system: ban hardcoded light-surface utilities. Use semantic
      // tokens instead (bg-surface-container-lowest for cards/modals,
      // bg-surface-muted for page washes/wells). See
      // docs_wiki/LIGHT_THEME_AUDIT.md. Non-standard shades (slate-150, …)
      // are defined in tailwind.config.js and remapped by the index.css
      // dark blanket — do not reintroduce raw surface steps.
      'no-restricted-syntax': ['error',
        {
          selector: 'Literal[value=/bg-white([\\s\\x2f]|$)|bg-(gray|slate)-50([\\s\\x2f]|$)/]',
          message: 'Hardcoded surface color banned — use bg-surface-container-lowest (cards) or bg-surface-muted (washes/wells).',
        },
        {
          selector: 'TemplateElement[value.raw=/bg-white([\\s\\x2f]|$)|bg-(gray|slate)-50([\\s\\x2f]|$)/]',
          message: 'Hardcoded surface color banned — use bg-surface-container-lowest (cards) or bg-surface-muted (washes/wells).',
        },
      ],
    },
  },
];
