import '@fontsource-variable/inter'
import './styles/globals.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { registerBuiltInAdapters } from '@adapters/index'
import { ErrorBoundary } from './components/ui/ErrorBoundary'
import App from './App'

// Adapters must be registered before the store talks to them.
registerBuiltInAdapters()

// Files dropped outside a drop zone must not navigate away from the app.
for (const type of ['dragover', 'drop'] as const) {
  window.addEventListener(type, (event) => event.preventDefault())
}

// Pause CSS animations while the desktop window is hidden/occluded to prevent idle GPU burn.
const syncWindowHiddenAttr = () => {
  if (document.visibilityState === 'hidden') {
    document.documentElement.dataset.windowHidden = 'true'
  } else {
    delete document.documentElement.dataset.windowHidden
  }
}
syncWindowHiddenAttr()
document.addEventListener('visibilitychange', syncWindowHiddenAttr)

const container = document.getElementById('root')
if (!container) throw new Error('Root element #root not found')

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
)
