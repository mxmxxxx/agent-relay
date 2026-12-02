// Only display commands for the local CLI whose login was explicitly reported as missing.
export function loginInstruction(agent) {
  if (agent.id === 'codex') return 'Codex CLI 待登录。请在终端运行 codex login。';
  if (agent.id === 'claude') return 'Claude Code 待登录。请在项目目录运行 node claude-login.mjs。';
  return (agent.label || agent.id) + ' 待登录。请在对应的 CLI 完成登录。';
}
