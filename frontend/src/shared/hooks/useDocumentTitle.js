import { useEffect } from 'react'

const BRAND = 'CareerSync AI'

/**
 * Set the document title for the current route.
 *
 * Each route owns its own title and there is no previous-title restore: the
 * route table in App.jsx derives one from the pathname and every navigation
 * sets a fresh value. Unknown paths fall through to "Not found", so the tab
 * never keeps a stale page name.
 */
export const useDocumentTitle = (pageTitle) => {
  useEffect(() => {
    const title = typeof pageTitle === 'string' ? pageTitle.trim() : ''
    document.title = title ? `${title} · ${BRAND}` : BRAND
  }, [pageTitle])
}

export default useDocumentTitle
