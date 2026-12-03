// FIRST, before anything that could run app code: installs the comment-mode
// window-capture listeners at module init (lib/global-input.ts). Import order
// is the contract — an app listener registered earlier would win instead.
import './lib/global-input'
import { handleOverlayVueError } from './lib/errors'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import cssText from './styles.css?inline'

// 6.8: structural attribution. Vue calls this only for errors raised inside
// the overlay's own components, so it is ours without looking at a stack.
// There is deliberately no window error/unhandledrejection listener: an error
// the reviewed page throws is never the overlay's business. The trade-off: an
// overlay error that escapes both this handler and an overlay catch (e.g. an
// unhandled rejection in non-component code) is not reported.
function mount() {
  if (document.getElementById('c11n-root')) return
  const host = document.createElement('div')
  host.id = 'c11n-root'
  document.body.appendChild(host)
  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = cssText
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
