/**
 * Waiting for Pax's answer to a message the walkthrough just sent.
 *
 * Until 2026-12-23 the walkthrough only watched for an answer. When Pax
 * refused the message, the page said why (`pax-turn-failure`), and the check
 * waited out its full minute and reported "never populated". Three tries of
 * that at 18 screen sizes used up the job's hour, so every run from 2026-12-18
 * was cancelled before anything could say what was wrong.
 *
 * A refusal now ends the wait at once, in the page's own words. Silence still
 * takes the whole wait, and is reported with the status the chat request got.
 */
interface PaxAnswerProbe {
  /** The answer shown so far, "" when there is none. */
  readAnswer: () => Promise<string>;
  /** The page's own notice that the message failed, "" when there is none. */
  readRefusal: () => Promise<string>;
  /** Status of the chat request, or null while none has come back. */
  chatStatus: () => number | null;
  timeoutMs: number;
  pause: (ms: number) => Promise<void>;
  now: () => number;
}

/** Shorter than this is a stray character or two, not an answer. */
const SHORTEST_ANSWER = 20;

export async function waitForPaxAnswer(probe: PaxAnswerProbe): Promise<void> {
  const status = () => {
    const code = probe.chatStatus();
    return code === null ? "the chat request got no response" : `the chat request answered ${code}`;
  };
  const deadline = probe.now() + probe.timeoutMs;
  for (;;) {
    if ((await probe.readAnswer()).trim().length > SHORTEST_ANSWER) return;
    const refusal = (await probe.readRefusal()).replace(/\s+/g, " ").trim();
    if (refusal) throw new Error(`Pax did not answer: the page says "${refusal}" (${status()})`);
    if (probe.now() >= deadline) {
      throw new Error(
        `Pax response bubble never populated for the personalization probe in ${Math.round(probe.timeoutMs / 1000)}s, and the page shows no reason (${status()})`,
      );
    }
    await probe.pause(1000);
  }
}
