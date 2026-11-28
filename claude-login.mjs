import { fileURLToPath } from 'node:url';
import { manageClaudeLogin } from './adapters.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
try {
  if (args.length === 1 && ['-h','--help'].includes(args[0])) {
    console.log('交互登录：node claude-login.mjs\n只检查状态：node claude-login.mjs --status');
  } else if (!args.length) {
    await manageClaudeLogin(root, 'login');
    console.log('原厂登录流程已结束。请返回 Agent Relay，从上次失败的阶段重试。');
  } else if (args.length === 1 && args[0] === '--status') {
    const status = await manageClaudeLogin(root, 'status');
    const labels = {logged_in:'CLI 报告已登录',logged_out:'CLI 报告尚未登录',unknown:'无法确认登录状态'};
    console.log('Claude Code ' + labels[status] + '。');
    process.exitCode = status === 'logged_in' ? 0 : 1;
  } else {
    throw new Error('用法：node claude-login.mjs [--status | --help]');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
