import { describe, expect, it } from 'vitest';

import { shouldStartQuestionDrag } from './questionDrag.js';

describe('question card drag', () => {
  it('does not start a card drag from an answer input', () => {
    const row = document.createElement('div');
    const input = document.createElement('input');
    row.append(input);

    expect(shouldStartQuestionDrag(input)).toBe(false);
  });

  it('still starts a card drag from non-interactive card content', () => {
    const heading = document.createElement('h2');

    expect(shouldStartQuestionDrag(heading)).toBe(true);
  });
});
