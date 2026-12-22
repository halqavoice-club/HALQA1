'use strict';

// Story reaction allowlist — both heart emoji variants (U+2764 U+FE0F and U+2764)
const STORY_REACTION_TYPES = Object.freeze([
  '\u2764\uFE0F', // ❤️ — with variation selector
  '\u2764',      // ❤  — without variation selector
  '\uD83D\uDE02', // 😂
  '\uD83D\uDE2E', // 😮
  '\uD83D\uDE22', // 😢
  '\uD83D\uDE21', // 😡
  '\uD83D\uDC4D', // 👍
  '\uD83D\uDD25', // 🔥
]);

module.exports = { STORY_REACTION_TYPES };
