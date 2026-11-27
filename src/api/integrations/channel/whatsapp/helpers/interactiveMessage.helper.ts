import { BinaryNode } from 'baileys';

/**
 * Biz node required by WhatsApp to deliver and render native flow buttons (interactiveMessage).
 * Backport from develop (PR #2526): without it, sendButtons returns 201 but the message is never delivered (#2404).
 */
export function buildInteractiveBizNode(): BinaryNode {
  return {
    tag: 'biz',
    attrs: {},
    content: [
      {
        tag: 'interactive',
        attrs: { type: 'native_flow', v: '1' },
        content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }],
      },
    ],
  };
}
