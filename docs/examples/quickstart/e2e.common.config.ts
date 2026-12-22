import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

export default {
  agents: { default: { model: gateway('openai/gpt-6-luna-fast') } },
  // One dev server for both targets, reused when one already runs on the port.
  services: { app: server({ executable: 'npm', args: ['run', 'dev'], port: 3000, host: 'localhost', reuseExisting: true }) },
  targets: [
    { name: 'desktop', engine: web({ app: { service: 'app' }, viewport: { width: 1440, height: 900 } }) },
    { name: 'phone', engine: web({ app: { service: 'app' }, viewport: { width: 390, height: 844 } }) },
  ],
  timeout: 180_000,
  workers: 4,
  reporters: ['list', 'junit'],
  video: 'retain-on-failure',
} satisfies E2EConfig;
