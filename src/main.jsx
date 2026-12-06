import { Component, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'

class AppErrorBoundary extends Component {
  state = { hasError: false }

  static getDerivedStateFromError() {
    return { hasError: true }
  }

  componentDidCatch(error, info) {
    console.error('Community Saving render error:', error, info)
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="auth-screen" role="alert">
          <section className="auth-card">
            <strong>Community Saving could not render.</strong>
            <span>Check the browser console for details. Your saved records were not changed.</span>
          </section>
        </main>
      )
    }

    return this.props.children
  }
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
)
