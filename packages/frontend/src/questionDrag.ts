/** Whether a pointer drag should move a question card. */
export function shouldStartQuestionDrag(target: EventTarget | null): boolean {
  return !(
    target instanceof Element &&
    target.closest('input, textarea, select, button, a, [contenteditable="true"]')
  );
}
