import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  plugins: [react(), VitePWA({
    registerType: 'autoUpdate',
    includeAssets: ['favicon.svg'],
    manifest: {
      name: 'DebtTracker – Schulden fair verwalten',
      short_name: 'DebtTracker',
      description: 'Private Schulden zwischen Freunden einfach und fair verwalten.',
      theme_color: '#0b100e',
      background_color: '#0b100e',
      display: 'standalone',
      start_url: '/',
      icons: [{ src: '/pwa-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
    },
  })],
})
