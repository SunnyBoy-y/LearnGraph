/** Measure at most once per frame; token updates do not rebind this tracker. */
export function trackConversationQuestions(ids: string[], select: (id: string) => void): () => void {
  let frame: number | undefined;
  const measure = () => {
    frame = undefined;
    const anchor = Math.min(window.innerHeight * .42, 320);
    let closest: string | undefined;
    let distance = Infinity;
    for (const id of ids) {
      const element = document.getElementById('conversation-jump-' + id);
      if (!element) continue;
      const next = Math.abs(element.getBoundingClientRect().top - anchor);
      if (next < distance) { closest = id; distance = next; }
    }
    if (closest) select(closest);
  };
  const schedule = () => {
    if (frame === undefined) frame = window.requestAnimationFrame(measure);
  };
  schedule();
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
  return () => {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    window.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', schedule);
  };
}
