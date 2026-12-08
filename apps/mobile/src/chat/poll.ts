import { LIMITS, payloadSchema } from '@pookie/shared';

/**
 * Pure poll logic (docs/PROTOCOL.md section 23). No I/O: unit tested without React Native / SQLite.
 * Options are identified by their index in the (immutable) poll.
 */

export interface PollInfo {
  optionCount: number;
  multi: boolean;
}

/** Sorted, de-duplicated copy of a choice list (the form that is stored and compared). */
export function normalizeChoices(choices: readonly number[]): number[] {
  return [...new Set(choices)].sort((a, b) => a - b);
}

/**
 * A vote is valid only as a whole: integer indexes inside the poll, no duplicates, and at most one
 * index when the poll is single-choice. `[]` (withdraw) is always valid.
 */
export function isValidVote(choices: readonly number[], poll: PollInfo): boolean {
  if (new Set(choices).size !== choices.length) return false;
  if (choices.length > poll.optionCount) return false;
  if (!poll.multi && choices.length > 1) return false;
  return choices.every((c) => Number.isInteger(c) && c >= 0 && c < poll.optionCount);
}

/** What my vote becomes after tapping option `index`. Single choice: tap again to withdraw. */
export function toggleChoice(current: readonly number[], index: number, multi: boolean): number[] {
  const has = current.includes(index);
  if (!multi) return has ? [] : [index];
  return normalizeChoices(has ? current.filter((c) => c !== index) : [...current, index]);
}

/** Reads the option count / multi flag out of a stored poll payload; null when it is not a valid poll. */
export function pollInfoOf(payloadJson: string | null | undefined): PollInfo | null {
  if (!payloadJson) return null;
  try {
    const parsed = payloadSchema.safeParse(JSON.parse(payloadJson));
    if (!parsed.success || parsed.data.type !== 'poll') return null;
    return { optionCount: parsed.data.options.length, multi: parsed.data.multi };
  } catch {
    return null;
  }
}

export interface PollVoteInput {
  voterId: string;
  choices: readonly number[];
}

export interface PollTally {
  /** votes per option */
  counts: number[];
  /** voter ids per option, in the order the votes were given */
  voters: string[][];
  /** people who voted at all (a multi vote counts once) */
  totalVoters: number;
  /** my current choices */
  mine: number[];
}

/** Votes that do not fit the poll are skipped, so a bad row can never skew or crash the result. */
export function tallyPoll(poll: PollInfo, votes: readonly PollVoteInput[], myId: string): PollTally {
  const counts = Array.from({ length: poll.optionCount }, () => 0);
  const voters: string[][] = Array.from({ length: poll.optionCount }, () => []);
  let totalVoters = 0;
  let mine: number[] = [];
  const seen = new Set<string>();
  for (const v of votes) {
    if (seen.has(v.voterId)) continue; // one vote per voter
    if (v.choices.length === 0 || !isValidVote(v.choices, poll)) continue;
    seen.add(v.voterId);
    totalVoters += 1;
    for (const c of v.choices) {
      counts[c] = (counts[c] ?? 0) + 1;
      voters[c]?.push(v.voterId);
    }
    if (v.voterId === myId) mine = normalizeChoices(v.choices);
  }
  return { counts, voters, totalVoters, mine };
}

/** Whole-number percent of voters who picked an option (0 when nobody voted). */
export function votePercent(count: number, totalVoters: number): number {
  return totalVoters <= 0 ? 0 : Math.round((count / totalVoters) * 100);
}

/** Result of the poll composer: trimmed, empty options dropped. `null` when it cannot be sent. */
export function buildPollDraft(
  question: string,
  options: readonly string[],
  multi: boolean,
): { question: string; options: string[]; multi: boolean } | null {
  const q = question.trim();
  const opts = options.map((o) => o.trim()).filter((o) => o.length > 0);
  if (q.length === 0 || q.length > LIMITS.maxPollQuestionChars) return null;
  if (opts.length < LIMITS.minPollOptions || opts.length > LIMITS.maxPollOptions) return null;
  if (opts.some((o) => o.length > LIMITS.maxPollOptionChars)) return null;
  // The same option twice would be two buttons that mean one thing.
  if (new Set(opts.map((o) => o.toLowerCase())).size !== opts.length) return null;
  return { question: q, options: opts, multi };
}
