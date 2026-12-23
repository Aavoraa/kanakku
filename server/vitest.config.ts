import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Tests never read the project's .env: no real API key, no real calls, no cost. The model is mocked per test.
    // Any AI setting in the computer's own environment is blanked too, so a real key never reaches a test.
    env: {
      ENV_FILE: 'no-env-file-in-tests', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '',
      LEDGERAI_PROVIDER: '', LEDGERAI_API_KEY: '', LEDGERAI_MODEL: '', LEDGERAI_FALLBACK_MODELS: '', MONGODB_URL: '', KANNAKU_ALLOWED_EMAILS: '',
    },
  },
});
