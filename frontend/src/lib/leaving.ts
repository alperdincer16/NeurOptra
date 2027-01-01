/** What a page with work that is not stored has to say before it goes: a link in a message leads away from it, or the session ends. */
type Question = () => Promise<boolean>;
let open: { mayGo: Question; hasWork: () => boolean } | null = null;

/** `mayGo` says whether the page may be left now, `hasWork` whether something would be lost with it. Returns how to end that. */
export function askBeforeLeaving(mayGo: Question, hasWork: () => boolean = () => false): () => void {
  const page = { mayGo, hasWork };
  open = page;
  return () => {
    if (open === page) open = null;
  };
}
/** Goes as soon as the page that is open lets it. */
export async function leaveFor(go: () => void): Promise<void> {
  if (!open || (await open.mayGo())) go();
}
export const hasWork = (): boolean => open?.hasWork() ?? false;
