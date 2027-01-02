// The relay for sharing mobile data, a program of its own beside server.js. It needs no rights and no network, only its two Unix sockets.
import { logError } from '../http.js';
import { loadConfig } from './config.js';
import { createRelay } from './server.js';

let relay;
try {
  relay = createRelay(loadConfig(process.env));
  await relay.start();
} catch (error) {
  console.error(`不能启动：${error.message}`);
  process.exit(1);
}
process.on('uncaughtException', logError); // the trouble of one connection, not the end for everybody

async function stop() {
  console.log('正在停止');
  await relay.stop();
  process.exit();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
console.log('已启动');
