// FIRST, before anything that could run app code: installs the comment-mode
// window-capture listeners at module init (lib/global-input.ts). Import order
// is the contract — an app listener registered earlier would win instead.
import './lib/global-input'
import { handleOverlayVueError } from './lib/errors'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import cssText from './styles.css?inline'

// 6.8: structural attribution. Vue calls this for errors raised while the
// overlay's own app renders, so it is ours without looking at a stack. There
// is deliberately no window error/unhandledrejection listener: no host error
// is ATTRIBUTED to the overlay by a global listener, though one that passes
// through an overlay catch (an app-patched fetch the overlay calls) or this
// handler IS reported. The trade-off: an overlay error that escapes both this
// handler and an overlay catch (e.g. an unhandled rejection in non-component
// code) is not reported.
const style = document.createElement('style')
style.textContent = cssText

// Dev server only (compiled out of the bundle): restyle the shadow root in
// place instead of a full page reload when styles.css changes.
if (import.meta.hot) {
  import.meta.hot.accept('./styles.css?inline', (mod) => {
    if (mod) style.textContent = mod.default
  })
}

function mount() {
  if (document.getElementById('c11n-root')) return
  const host = document.createElement('div')
  host.id = 'c11n-root'
  document.body.appendChild(host)
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.appendChild(style)
  const target = document.createElement('div')
  shadow.appendChild(target)
  const app = createApp(App)
  app.config.errorHandler = handleOverlayVueError
  app.use(createPinia()).mount(target)
}

document.readyState === 'loading'
  ? document.addEventListener('DOMContentLoaded', mount)
  : mount()
