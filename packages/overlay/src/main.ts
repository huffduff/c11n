// FIRST, before anything that could run app code: installs the comment-mode
// window-capture listeners at module init (lib/global-input.ts). Import order
// is the contract — an app listener registered earlier would win instead.
import './lib/global-input'
import { installErrorBeacon } from './lib/errors'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import cssText from './styles.css?inline'

// Installed before the app mounts, so a failure in the first render is caught.
installErrorBeacon()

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
  createApp(App).use(createPinia()).mount(target)
}

document.readyState === 'loading'
  ? document.addEventListener('DOMContentLoaded', mount)
  : mount()
