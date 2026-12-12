import { StrictMode } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import './index.css'

// StrictMode double-invokes effects in development only, which is where the
// render/effect bugs it catches actually surface. The production mount is the bare
// tree: no double fetch, no double stream, no changed behaviour.
const tree = import.meta.env.DEV ? (
  <StrictMode>
    <App />
  </StrictMode>
) : (
  <App />
)

ReactDOM.createRoot(document.getElementById('root')).render(tree)
