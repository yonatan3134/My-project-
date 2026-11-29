// Runs the on-device model off the page's main thread (see device-ai.js).
import { WebWorkerMLCEngineHandler } from './vendor/web-llm/index.js';

const handler = new WebWorkerMLCEngineHandler();
self.onmessage = (msg) => handler.onmessage(msg);
