import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'
import { cleanup, configure } from '@testing-library/react'

// Unmount React trees between tests
afterEach(() => {
  cleanup()
})

// Lazy route/modal chunks can take longer than the 1s default under a loaded
// full-suite run; keep assertion behavior unchanged but allow the chunk fetch.
configure({ asyncUtilTimeout: 5000 })

// Minimal browser-API stubs used by streaming hooks.
// Individual tests may override these with their own doubles.
if (!window.matchMedia) {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })
}

if (!window.ResizeObserver) {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

if (!window.IntersectionObserver) {
  window.IntersectionObserver = class {
    constructor(callback) {
      this.callback = callback
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
}

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

// Node 24 exposes undici's Request while jsdom provides AbortController; the
// two realms can reject each other's AbortSignal in `new Request(url, { signal })`.
// React Router's data router constructs a Request on every navigation. When the
// combination is rejected, wrap Request and drop the signal (tests never rely on
// request abort propagation) so client-side navigation behaves like a browser.
if (typeof globalThis.Request === 'function') {
  try {
    new globalThis.Request('http://localhost/', { signal: new AbortController().signal })
  } catch {
    const NativeRequest = globalThis.Request
    globalThis.Request = class Request extends NativeRequest {
      constructor(input, init = {}) {
        const { signal: _signal, ...rest } = init || {}
        super(input, rest)
      }
    }
  }
}
