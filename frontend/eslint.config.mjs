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
      reportUnusedDisableDirectives: 'error',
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
      'react/react-in-jsx-scope': 'off',
      'react/no-unescaped-entities': 'off',
      'no-extra-semi': 'off',
      'react-refresh/only-export-components': 'off',
      'react/prop-types': 'off',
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
        // WCAG 2.2 AA contrast guardrails: raw status swatches (success/warning/error)
        // are wash/border tokens, unguarded text-primary-400 fails light contrast, and
        // opacity-80 dims semantic ink tokens below 4.5:1. For permanently dark
        // surfaces, use a documented `// eslint-disable-next-line no-restricted-syntax`.
        {
          selector: 'Literal[value=/(^|[\\s:])text-(success|warning|error)([\\s\\x2f]|$)/]',
          message: 'Raw status foreground swatch banned — use text-success-ink, text-warning-ink, or text-error-ink for WCAG 2.2 AA contrast.',
        },
        {
          selector: 'TemplateElement[value.raw=/(^|[\\s:])text-(success|warning|error)([\\s\\x2f]|$)/]',
          message: 'Raw status foreground swatch banned — use text-success-ink, text-warning-ink, or text-error-ink for WCAG 2.2 AA contrast.',
        },
        {
          selector: 'Literal[value=/(^|\\s)((?!dark:)[a-z0-9-]+:)*text-primary-400([\\s\\x2f]|$)/]',
          message: 'Unguarded light-mode text-primary-400 fails WCAG contrast — use text-primary or pair text-primary-600 with dark:text-primary-400.',
        },
        {
          selector: 'TemplateElement[value.raw=/(^|\\s)((?!dark:)[a-z0-9-]+:)*text-primary-400([\\s\\x2f]|$)/]',
          message: 'Unguarded light-mode text-primary-400 fails WCAG contrast — use text-primary or pair text-primary-600 with dark:text-primary-400.',
        },
        {
          selector: 'Literal[value=/(^|\\s)opacity-80(\\s|$)/]',
          message: 'opacity-80 dimming degrades semantic ink contrast in light mode — use semantic ink tokens and font-size/weight hierarchy instead.',
        },
        {
          selector: 'TemplateElement[value.raw=/(^|\\s)opacity-80(\\s|$)/]',
          message: 'opacity-80 dimming degrades semantic ink contrast in light mode — use semantic ink tokens and font-size/weight hierarchy instead.',
        },
        // Deprecated Tailwind CSS flex utilities: use canonical shrink-* and grow shorthands.
        {
          selector: 'Literal[value=/(^|[\\s:!])flex-shrink(-[a-z0-9\\[\\]._-]+)?(\\s|$)/]',
          message: 'Deprecated Tailwind flex-shrink utility banned — use shrink or shrink-* (e.g. shrink-0) instead.',
        },
        {
          selector: 'TemplateElement[value.raw=/(^|[\\s:!])flex-shrink(-[a-z0-9\\[\\]._-]+)?(\\s|$)/]',
          message: 'Deprecated Tailwind flex-shrink utility banned — use shrink or shrink-* (e.g. shrink-0) instead.',
        },
        {
          selector: 'Literal[value=/(^|[\\s:!])flex-grow(-[a-z0-9\\[\\]._-]+)?(\\s|$)/]',
          message: 'Deprecated Tailwind flex-grow utility banned — use grow or grow-* (e.g. grow, grow-0) instead.',
        },
        {
          selector: 'TemplateElement[value.raw=/(^|[\\s:!])flex-grow(-[a-z0-9\\[\\]._-]+)?(\\s|$)/]',
          message: 'Deprecated Tailwind flex-grow utility banned — use grow or grow-* (e.g. grow, grow-0) instead.',
        },
        // WCAG 2.2 SC 1.3.1 / Technique G141 heading hierarchy guardrails:
        // .app-section-title styles major page sections (h2). Applying it to
        // h1 or h3-h6 indicates a mismatched or skipped heading level. Modal
        // content sections sitting under Modal.jsx's h2 title may use a
        // documented `// eslint-disable-next-line no-restricted-syntax`.
        {
          selector: 'JSXOpeningElement[name.name=/^(h1|h[3-6])$/] JSXAttribute[name.name="className"] Literal[value=/(^|\\s)app-section-title(\\s|$)/]',
          message: 'Do not apply .app-section-title to h1 or h3-h6 — use <Heading level={2} variant="section"> for page sections, or add a documented eslint-disable comment for modal content under Modal.jsx h2.',
        },
        {
          selector: 'JSXOpeningElement[name.name=/^(h1|h[3-6])$/] JSXAttribute[name.name="className"] TemplateElement[value.raw=/(^|\\s)app-section-title(\\s|$)/]',
          message: 'Do not apply .app-section-title to h1 or h3-h6 — use <Heading level={2} variant="section"> for page sections, or add a documented eslint-disable comment for modal content under Modal.jsx h2.',
        },
        // .app-page-title styles primary page titles (h1). Applying it to raw
        // h2-h6 indicates a mismatched heading level (or missing h1); use
        // <Heading level={1} variant="page"> or <Heading level={2} variant="page">
        // explicitly when a split-panel layout already has an h1.
        {
          selector: 'JSXOpeningElement[name.name=/^h[2-6]$/] JSXAttribute[name.name="className"] Literal[value=/(^|\\s)app-page-title(\\s|$)/]',
          message: 'Do not apply .app-page-title to raw h2-h6 — use <Heading level={1} variant="page"> for page titles, or <Heading level={2} variant="page"> when the page already has an h1.',
        },
        {
          selector: 'JSXOpeningElement[name.name=/^h[2-6]$/] JSXAttribute[name.name="className"] TemplateElement[value.raw=/(^|\\s)app-page-title(\\s|$)/]',
          message: 'Do not apply .app-page-title to raw h2-h6 — use <Heading level={1} variant="page"> for page titles, or <Heading level={2} variant="page"> when the page already has an h1.',
        },
        {
          selector: 'JSXOpeningElement[name.name=/^h[1-6]$/] JSXAttribute[name.name="className"] JSXExpressionContainer:not(:has(Literal)):not(:has(TemplateElement))',
          message: 'Do not pass a dynamic className to raw headings - use <Heading> so page/section styling and heading-level guardrails stay enforceable.',
        },
        // Static companion to Heading.jsx's runtime RangeError for
        // variant="section" on level >= 3.
        {
          selector: 'JSXOpeningElement[name.name="Heading"]:has(JSXAttribute[name.name="variant"] Literal[value="section"]):has(JSXAttribute[name.name="level"] JSXExpressionContainer > Literal[value>=3])',
          message: 'Do not pass variant="section" to <Heading level={3..6}> — reserve variant="section" for level 2 page sections.',
        },
        {
          selector: 'JSXOpeningElement[name.name="Heading"] JSXAttribute[name.name="variant"] JSXExpressionContainer',
          message: 'Pass a literal variant to <Heading> so the page/section guardrail can be enforced (a dynamic variant can bypass the level check).',
        },
        {
          selector: 'JSXOpeningElement[name.name="Heading"]:has(JSXAttribute[name.name="variant"] Literal[value="section"]):has(JSXAttribute[name.name="level"] JSXExpressionContainer):not(:has(JSXAttribute[name.name="level"] JSXExpressionContainer Literal))',
          message: 'Use a literal level={2} with <Heading variant="section"> - dynamic levels can bypass the section-vs-page guardrail.',
        },
      ],
    },
  },
];
