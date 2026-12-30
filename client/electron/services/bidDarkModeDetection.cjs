const { splitUserTextByContextLimit } = require('../utils/userTextSplitter.cjs');

const JEV_SEGMENT_LIMIT = 200000;
const darkBidQuestion = {
  instructions: '本次招标文件对投标文件（技术标或整本响应文件）是否明确提出了“暗标”编制或暗标评审要求？',
  criteria: {
    true: '原文明确规定投标文件（或其技术部分/施工组织设计/技术方案）采用“暗标”方式编制或评审，或明确规定不得出现投标人名称、徽标、暗号、特定版式/色彩标记否则按废标/扣分处理的暗标匿名条款。',
    false: '原文未要求采用暗标编制或评审，正常要求署名盖章，或仅在通用电子招投标系统术语中提及“暗标”但本项目适用“明标”。',
  },
};

// 按字符边界无重叠切分 Jev 模型输入文本。
function splitJevSegments(markdown) {
  if (markdown.length <= JEV_SEGMENT_LIMIT) return [markdown];
  const segments = [];
  let start = 0;
  let offset = 0;
  let count = 0;
  for (const character of markdown) {
    offset += character.length;
    if (++count === JEV_SEGMENT_LIMIT) {
      segments.push(markdown.slice(start, offset));
      start = offset;
      count = 0;
    }
  }
  if (start < offset) segments.push(markdown.slice(start));
  return segments;
}

// 自动识别当前投标范围招标原文是否包含暗标要求；优选 Jev 模型，失败或未配置时回退普通文本模型。
async function detectBidDarkMode(markdown, aiService, signal) {
  const config = aiService.getConfig();
  const { jev_base_url: baseUrl, jev_model_name: modelName, jev_api_key: apiKey } = config.components;
  let textInputs = [markdown];
  if (apiKey) {
    const segments = splitJevSegments(markdown);
    const results = await Promise.allSettled(segments.map((state) => aiService.requestJevNoul({
      baseUrl, modelName, apiKey, state, question: darkBidQuestion, signal,
    })));
    signal?.throwIfAborted();
    const unexpected = results.find((result) => result.status === 'rejected' && !result.reason?.isAiRequestError);
    if (unexpected) throw unexpected.reason;
    if (results.some((result) => result.status === 'fulfilled' && result.value >= 0.5)) return 'dark';
    textInputs = segments.filter((_segment, index) => results[index].status === 'rejected');
  }

  const results = await Promise.allSettled(textInputs
    .flatMap((text) => splitUserTextByContextLimit(text, config))
    .map((text) => aiService.requestJson({
      messages: [
        {
          role: 'system',
          content: `${darkBidQuestion.instructions}\n是：${darkBidQuestion.criteria.true}\n否：${darkBidQuestion.criteria.false}\n只返回 JSON 对象，字段 is_dark_bid 必须为布尔值，JSON 格式：{"is_dark_bid":false}。`,
        },
        { role: 'user', content: text },
      ],
      signal,
      logTitle: '自动识别暗标',
      progressLabel: '自动识别暗标',
      validator(result) {
        if (typeof result?.is_dark_bid !== 'boolean') {
          throw new Error('is_dark_bid 必须是布尔值');
        }
      },
    })));
  signal?.throwIfAborted();
  if (results.some((result) => result.status === 'fulfilled' && result.value.is_dark_bid)) return 'dark';
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return 'bright';
}

module.exports = { detectBidDarkMode };
