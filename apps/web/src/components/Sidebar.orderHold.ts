const RELEASE_AFTER_MS = 2000;

/**
 * Reports when the user is at the list: from the first pointer move over it until two seconds after
 * the last one, and while keyboard focus is inside it. A pointer resting there while the user types
 * elsewhere does not hold.
 */
export function createSidebarOrderHold(node: HTMLElement, onHeldChange: (held: boolean) => void) {
  let held = false;
  let focused = false;
  let lastMoveAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const setHeld = (next: boolean) => {
    if (held === next) return;
    held = next;
    onHeldChange(next);
  };
  const check = () => {
    timer = null;
    if (focused) return;
    const idle = Date.now() - lastMoveAt;
    if (idle >= RELEASE_AFTER_MS) setHeld(false);
    else timer = setTimeout(check, RELEASE_AFTER_MS - idle);
  };
  const touch = () => {
    lastMoveAt = Date.now();
    setHeld(true);
    timer ??= setTimeout(check, RELEASE_AFTER_MS);
  };
  const focusIn = (event: FocusEvent) => {
    if (!(event.target instanceof Element) || !event.target.matches(":focus-visible")) return;
    focused = true;
    setHeld(true);
  };
  const focusOut = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && node.contains(event.relatedTarget)) return;
    focused = false;
    touch();
  };
  node.addEventListener("pointermove", touch);
  node.addEventListener("focusin", focusIn);
  node.addEventListener("focusout", focusOut);
  return {
    dispose() {
      node.removeEventListener("pointermove", touch);
      node.removeEventListener("focusin", focusIn);
      node.removeEventListener("focusout", focusOut);
      if (timer !== null) clearTimeout(timer);
    },
  };
}
