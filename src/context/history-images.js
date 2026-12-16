function imageBlocks(content) {
  if (!Array.isArray(content)) return [];
  return content.flatMap(block => {
    if (block?.type === 'tool_result') return imageBlocks(block.content);
    if (block?.type === 'image' || block?.type === 'image_url' || block?.type === 'input_image') {
      return [block];
    }
    return [];
  });
}

function historyImages(messages) {
  return messages.flatMap(message => imageBlocks(message?.content));
}

// Compacted tool results lose their paired tool calls. Carry their images
// as ordinary user content so the provider can still process the bytes.
function withHistoryImages(text, messages) {
  const images = historyImages(messages);
  if (!images.length) return text;
  return [
    ...(text ? [{ type: 'text', text }] : []),
    { type: 'text', text: '[Images from earlier messages]' },
    ...images,
  ];
}

module.exports = { historyImages, withHistoryImages };
