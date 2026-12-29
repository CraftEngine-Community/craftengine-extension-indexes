export const textLimits = {name: 120, author: 100, description: 500};

const graphemes = new Intl.Segmenter('und', {granularity: 'grapheme'});
const wide = /[\p{Ideographic}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Emoji_Presentation}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6\ufe0f\u20e3]/u;

// Estimate width per grapheme without relying on the locale of the submission.
export function listingText(value, field, warnings, path = field, required = true) {
  const limit = textLimits[field];
  if (typeof value !== 'string' || !value.isWellFormed() || /[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(value)) {
    throw new Error('Expected single-line text without control characters.');
  }
  const text = value.trim();
  if (!text && !required) return '';
  if (!/[^\s\p{M}\p{Cf}]/u.test(text)) throw new Error('Enter non-blank text.');
  let width = 0, end = 0, kept = 0;
  for (const {segment, index} of graphemes.segment(text)) {
    // Bound invisible or combining sequences as well as the rendered width.
    if (segment.length > 32) throw new Error('A character contains too many combining marks.');
    width += wide.test(segment) ? 2 : 1;
    if (width < limit && segment.trim()) {
      end = index + segment.length;
      kept = width;
    }
  }
  if (width <= limit) return text;
  if (!warnings) throw new Error('The ' + field + ' exceeds its width limit of ' + limit + '.');
  warnings[path] = {from: width, to: kept + 1, limit};
  return text.slice(0, end) + '…';
}
