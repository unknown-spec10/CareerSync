/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // Brand ramp. The app reads 50-950 through semantic roles below;
        // these steps stay because the brand ramp itself is referenced.
        primary: {
          DEFAULT: 'var(--color-primary)',
          50: '#e6f2ff',
          100: '#cce5ff',
          200: '#99ccff',
          300: '#66b3ff',
          400: '#3399ff',
          500: '#2557a7',
          600: '#1d4489',
          700: '#16346b',
          800: '#0e244d',
          900: '#07142f',
          950: '#030b1a', // deepest navy — dark-mode CTA/panel stop
        },
        // Semantic roles. CSS-var backed so light/dark are defined once in
        // index.css; components never name a raw palette step for surface or
        // text colour.
        canvas: 'var(--color-canvas)',
        'surface-raised': 'var(--color-surface-raised)',
        'surface-overlay': 'var(--color-surface-overlay)',
        'surface-sunken': 'var(--color-surface-sunken)',
        hairline: 'var(--color-hairline)',
        'hairline-strong': 'var(--color-hairline-strong)',
        'control-border': 'var(--color-control-border)',
        'control-border-hover': 'var(--color-control-border-hover)',
        ink: 'var(--color-ink)',
        'ink-muted': 'var(--color-ink-muted)',
        'ink-subtle': 'var(--color-ink-subtle)',
        // Remaining var-backed roles that the app still references directly.
        'primary-fixed-dim': 'var(--color-primary-fixed-dim)',
        'inverse-surface': 'var(--color-inverse-surface)',
        // Status + accent colours. Flat values: they are used as low-alpha
        // washes with an explicit dark: variant at the call site.
        warning: '#f59e0b',
        success: '#10b981',
        error: '#f43f5e',
        // Readable text colours for labels on a status wash. Var-backed so
        // light and dark flip together; defined in index.css.
        'success-ink': 'var(--color-success-ink)',
        'warning-ink': 'var(--color-warning-ink)',
        'error-ink': 'var(--color-error-ink)',
        'interactive-purple': '#a855f7',
        secondary: '#4b5e8a',
      },
      borderRadius: {
        sm: '0.25rem',
        DEFAULT: '0.5rem',
        md: '0.75rem',
        lg: '1.0rem',
        xl: '0.75rem', // Soft rounded-xl for bento grid cards (from design.md/mockups)
        // Premium additions — layout roles, not raw steps.
        card: '1.25rem',
        panel: '1.5rem',
        hero: '2rem',
        pill: '9999px',
        full: '9999px',
      },
      spacing: {
        xs: '4px',
        sm: '8px',
        md: '16px',
        lg: '24px',
        xl: '32px',
        base: '4px',
        gutter: '16px',
        'margin-mobile': '16px',
        'margin-desktop': '32px',
        'container-max': '1280px',
        // Section rhythm for the public landing experience.
        'section-xs': '3rem',
        'section-sm': '4.5rem',
        section: '6.5rem',
        'section-lg': '8.5rem',
        stack: '1.5rem',
      },
      fontFamily: {
        // index.html loads exactly these two families.
        display: ['Hanken Grotesk', 'Inter', 'sans-serif'],
        body: ['Inter', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      fontSize: {
        // Legacy display step still used by a couple of hero numbers.
        'display-lg': [
          '48px',
          { lineHeight: '56px', letterSpacing: '-0.01em', fontWeight: '700' },
        ],
        // Tightened role scale: fluid display sizes, readable body sizes,
        // and a crisp caption/overline pair.
        'display-2xl': [
          'clamp(2.75rem, 5.4vw, 4.25rem)',
          { lineHeight: '1.04', letterSpacing: '-0.032em', fontWeight: '800' },
        ],
        'display-xl': [
          'clamp(2.125rem, 3.6vw, 3.25rem)',
          { lineHeight: '1.06', letterSpacing: '-0.028em', fontWeight: '800' },
        ],
        'title-lg': [
          '1.5rem',
          { lineHeight: '1.2', letterSpacing: '-0.02em', fontWeight: '700' },
        ],
        title: [
          '1.25rem',
          { lineHeight: '1.3', letterSpacing: '-0.015em', fontWeight: '700' },
        ],
        'body-lg': [
          '1.125rem',
          { lineHeight: '1.65', letterSpacing: '-0.005em', fontWeight: '400' },
        ],
        body: ['1rem', { lineHeight: '1.65', fontWeight: '400' }],
        caption: ['0.8125rem', { lineHeight: '1.5', fontWeight: '500' }],
        overline: [
          '0.6875rem',
          { lineHeight: '1.2', letterSpacing: '0.16em', fontWeight: '700' },
        ],
      },
      boxShadow: {
        // Var-backed so dark mode keeps a soft, intentional sense of depth
        // (each --shadow-soft-* is redefined in the .dark token block).
        'soft-xs': 'var(--shadow-soft-xs)',
        'soft-sm': 'var(--shadow-soft-sm)',
        soft: 'var(--shadow-soft)',
        'soft-lg': 'var(--shadow-soft-lg)',
        'soft-xl': 'var(--shadow-soft-xl)',
        'glow-primary': 'var(--shadow-glow-primary)',
      },
    },
  },
  plugins: [],
}
