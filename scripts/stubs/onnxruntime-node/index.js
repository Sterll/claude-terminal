'use strict';

// See package.json: the voice worker bundles transformers.js's web build, which
// runs on onnxruntime-web. Reaching this file means something imported the
// Node build of transformers.js, which this app does not ship.
throw new Error('onnxruntime-node is stubbed in Claude Terminal: only the web build of transformers.js is bundled (src/renderer/voice/).');
