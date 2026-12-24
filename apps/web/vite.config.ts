import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { requirePublicOrigin } from './src/public-origin';

const publicOrigin = requirePublicOrigin(process.env.VITE_PUBLIC_ORIGIN);
if (process.env.PUBLIC_ORIGIN !== undefined && requirePublicOrigin(process.env.PUBLIC_ORIGIN) !== publicOrigin)
  throw Error('Public origin build configuration differs');
export default defineConfig({
  plugins: [vue(), {
    name: 'telemetry-asset-inventory',
    generateBundle(_options, bundle) {
      this.emitFile({ type: 'asset', fileName: 'telemetry-assets.json', source: JSON.stringify({
        schema_version: 1, public_origin: publicOrigin, release: process.env.SENTRY_RELEASE ?? null,
        assets: Object.values(bundle).filter(item => item.type === 'chunk').map(item => '/' + item.fileName).sort(),
      }) });
    },
  }],
  build: { sourcemap: 'hidden' },
  server: { proxy: { '/api': 'http://127.0.0.1:3100' } },
});
