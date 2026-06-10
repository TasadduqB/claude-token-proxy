// Heuristic token estimation (~4 chars/token for English/code mix).
// Used only for budgeting and savings accounting; real usage comes from API responses.

export function estimateText(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function estimateBlock(block) {
  if (block == null) return 0;
  if (typeof block === 'string') return estimateText(block);
  switch (block.type) {
    case 'text':
      return estimateText(block.text);
    case 'thinking':
      return estimateText(block.thinking);
    case 'tool_use':
      return estimateText(block.name) + estimateText(JSON.stringify(block.input ?? {})) + 10;
    case 'tool_result':
      return estimateContent(block.content) + 10;
    case 'image':
      return 1500; // flat estimate
    case 'document':
      return 2000; // flat estimate
    default:
      return estimateText(JSON.stringify(block));
  }
}

export function estimateContent(content) {
  if (content == null) return 0;
  if (typeof content === 'string') return estimateText(content);
  if (Array.isArray(content)) return content.reduce((sum, b) => sum + estimateBlock(b), 0);
  return estimateText(JSON.stringify(content));
}

export function estimateMessage(message) {
  if (!message) return 0;
  return estimateContent(message.content) + 4; // small per-message overhead
}

export function estimateRequest(body) {
  if (!body || typeof body !== 'object') return 0;
  let total = 0;
  if (body.system) total += estimateContent(body.system);
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) total += estimateMessage(m);
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    total += estimateText(JSON.stringify(body.tools));
  }
  return total;
}
