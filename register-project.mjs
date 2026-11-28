import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enroll } from './code-projects.mjs';
try {
  const [slug,repo,...extra]=process.argv.slice(2);
  if(!slug || !repo || extra.length) throw new Error('用法：node register-project.mjs <项目代号> <仓库绝对路径>');
  const here=path.dirname(fileURLToPath(import.meta.url));
  const root=path.resolve(process.env.RELAY_DATA_DIR || path.join(here,'data'));
  const project=await enroll(root,slug,repo);
  console.log(JSON.stringify({project:slug,...project},null,2));
} catch(e) {console.error(e.message);process.exitCode=1;}
