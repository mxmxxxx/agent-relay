import {createHash} from 'node:crypto';

const fields = ['sourceKey', 'title', 'commit', 'model', 'report'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function invalid(message) {
  throw Object.assign(new Error(message), {status:400});
}

export function normalizeReview(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !fields.includes(key) && key !== 'recipient') ||
      !fields.every(key => Object.hasOwn(input, key) && typeof input[key] === 'string')) {
    invalid('请提交来源摘要、标题、提交 SHA、模型和审核正文，可选接收席位。');
  }
  const {sourceKey, model, report} = input;
  if (Object.hasOwn(input, 'recipient') && (typeof input.recipient !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,47}$/i.test(input.recipient))) {
    invalid('接收席位须为不超过 48 位的席位标识。');
  }
  const title = input.title.trim();
  const commit = input.commit.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sourceKey)) invalid('来源摘要格式无效。');
  if (!title || title.length > 250) invalid('标题需为 1 至 250 个字符。');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) invalid('请提供完整的 Git 提交 SHA。');
  if (model.length > 128 || !/^claude-[a-z0-9][a-z0-9._-]*(?:\[[a-z0-9-]+\])?$/.test(model)) invalid('回执中的 Claude 模型标识无效。');
  if (!report.trim() || Buffer.byteLength(report) > 60_000) invalid('审核正文应在 60,000 字节以内，且不能为空。');
  const review = {sourceKey, title, commit, model, report};
  if (Object.hasOwn(input, 'recipient')) review.recipient = input.recipient;
  if (Buffer.byteLength(JSON.stringify(review)) > 64_000) invalid('审核内容超过本机接口的 64,000 字节上限。');
  return review;
}

export function reviewFromClaudeReceipt(receipt, {title, commit, recipient}) {
  if (receipt?.type !== 'result' || receipt.subtype !== 'success' || receipt.is_error !== false) {
    invalid('需要 Claude Code 成功完成的原始 JSON 结果回执。');
  }
  if (typeof receipt.uuid !== 'string' || !uuid.test(receipt.uuid)) invalid('回执缺少有效的结果 UUID。');
  const models = receipt.modelUsage && typeof receipt.modelUsage === 'object' && !Array.isArray(receipt.modelUsage)
    ? Object.keys(receipt.modelUsage) : [];
  if (models.length !== 1) invalid('回执须明确报告唯一使用的 Claude 模型。');
  // Hash the vendor's result UUID. Session IDs, billing and usage metadata stay in the input file.
  const sourceKey = createHash('sha256').update('hefu:claude-result:' + receipt.uuid.toLowerCase()).digest('hex');
  return normalizeReview({sourceKey, title, commit, model:models[0], report:receipt.result,
    ...(recipient !== undefined ? {recipient} : {})});
}
