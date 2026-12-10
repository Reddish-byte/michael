'use strict';

// Startup file for hosts that launch a CommonJS entry point, such as cPanel "Setup Node.js App" (Phusion Passenger).
// It registers tsx (so the TypeScript server runs without a separate compile step) and then loads the real server.
// See docs/TRUEHOST_DEPLOYMENT.md. On a host that runs a start command instead, use `node --import tsx server/index.ts`.
//
// Paths such as `dist`, the upload folder and the database folder are resolved from the working directory, so run from this
// file's folder whatever directory the host starts the process in.
process.chdir(__dirname);

import('tsx/esm/api')
  .then(({ register }) => {
    register();
    return import('./server/index.ts');
  })
  .catch((error) => {
    console.error('Creston startup failed:', error);
    process.exit(1);
  });
