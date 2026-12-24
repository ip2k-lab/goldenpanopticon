import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
// Fixture runs never proxy synthetic identities to any archive API.
export default defineConfig({ plugins: [vue(), {
  name: 'fixture-api-isolation',
  configureServer(server) {
    server.middlewares.use('/api', (_request, response) => { response.statusCode = 404; response.end('Synthetic fixture only'); });
  },
}], server: { host: '127.0.0.1', port: 5198, strictPort: true } });
