'use strict';

import('tsx/esm/api')
  .then(({ register }) => {
    register();
    return import('./server/index.ts');
  })
  .catch((error) => {
    console.error('Creston startup failed:', error);
    process.exit(1);
  });
