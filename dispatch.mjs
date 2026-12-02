#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runDispatchCli } from './skills/agent-relay/scripts/dispatch.mjs';

export { runDispatch } from './skills/agent-relay/scripts/dispatch.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runDispatchCli();
}
