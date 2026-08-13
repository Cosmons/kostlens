import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://kostlens.com",
  build: {
    /**
     * Never inline JS or CSS into the HTML.
     *
     * Our Caddy CSP is `script-src 'self'`, which blocks inline <script>
     * outright. Astro inlines small scripts by default, so the language
     * tabs and the whole cost calculator shipped dead to production: the
     * markup rendered, the page looked right, and nothing responded to a
     * click. Emitting real files keeps the strict CSP and a working page.
     */
    inlineStylesheets: "never",
  },
  vite: {
    build: {
      // 0 = never inline an asset, however small.
      assetsInlineLimit: 0,
    },
  },
});
