import type { Config } from 'tailwindcss';

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // status badge palette — kept aligned with backend state_machine.RUN_STATUS_CLASSES
        status: {
          active: '#16a34a',     // green-600
          error: '#dc2626',      // red-600
          disconnected: '#64748b', // slate-500
          pending: '#d97706',    // amber-600
          success: '#16a34a',
          failed: '#dc2626',
          running: '#2563eb',    // blue-600
          queued: '#64748b',
        },
      },
    },
  },
  plugins: [],
} satisfies Config;
