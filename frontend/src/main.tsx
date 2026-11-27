import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './index.css'
import './theme-layer.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)

// Fade out the static boot splash once React has painted its first frame.
const splash = document.getElementById('boot-splash')
if (splash) {
  const hide = () => {
    splash.style.opacity = '0'
    window.setTimeout(() => splash.remove(), 450)
  }
  requestAnimationFrame(() => window.setTimeout(hide, 220))
}
