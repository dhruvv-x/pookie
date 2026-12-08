import { describe, expect, it } from 'vitest';
import { buildPollDraft, isValidVote, normalizeChoices, pollInfoOf, tallyPoll, toggleChoice, votePercent } from './poll';

const single = { optionCount: 3, multi: false };
const multi = { optionCount: 4, multi: true };

describe('isValidVote', () => {
  it('accepts a withdrawal and in-range choices', () => {
    expect(isValidVote([], single)).toBe(true);
    expect(isValidVote([2], single)).toBe(true);
    expect(isValidVote([0, 3], multi)).toBe(true);
  });
  it('rejects the whole vote when any rule is broken', () => {
    expect(isValidVote([3], single)).toBe(false); // out of range
    expect(isValidVote([-1], single)).toBe(false);
    expect(isValidVote([0.5], single)).toBe(false);
    expect(isValidVote([0, 1], single)).toBe(false); // single choice
    expect(isValidVote([1, 1], multi)).toBe(false); // duplicate
    expect(isValidVote([0, 1, 2, 3, 4], multi)).toBe(false);
  });
});

describe('toggleChoice', () => {
  it('single choice: select, switch, tap again to withdraw', () => {
    expect(toggleChoice([], 1, false)).toEqual([1]);
    expect(toggleChoice([1], 2, false)).toEqual([2]);
    expect(toggleChoice([2], 2, false)).toEqual([]);
  });
  it('multi choice: add and remove, always sorted', () => {
    expect(toggleChoice([2], 0, true)).toEqual([0, 2]);
    expect(toggleChoice([0, 2], 2, true)).toEqual([0]);
    expect(toggleChoice([0], 0, true)).toEqual([]);
  });
  it('normalizeChoices sorts and de-duplicates', () => {
    expect(normalizeChoices([3, 1, 3, 0])).toEqual([0, 1, 3]);
  });
});

describe('tallyPoll', () => {
  it('counts per option, once per voter, and reports my choices', () => {
    const t = tallyPoll(
      multi,
      [
        { voterId: 'a', choices: [0, 1] },
        { voterId: 'b', choices: [1] },
        { voterId: 'me', choices: [3] },
      ],
      'me',
    );
    expect(t.counts).toEqual([1, 2, 0, 1]);
    expect(t.totalVoters).toBe(3);
    expect(t.mine).toEqual([3]);
    expect(t.voters[1]).toEqual(['a', 'b']);
  });
  it('ignores withdrawn, invalid and duplicate-voter rows instead of crashing', () => {
    const t = tallyPoll(
      single,
      [
        { voterId: 'a', choices: [] },
        { voterId: 'b', choices: [9] },
        { voterId: 'c', choices: [0, 1] }, // not allowed on a single-choice poll
        { voterId: 'd', choices: [2] },
        { voterId: 'd', choices: [0] }, // second row of the same voter
      ],
      'me',
    );
    expect(t.counts).toEqual([0, 0, 1]);
    expect(t.totalVoters).toBe(1);
    expect(t.mine).toEqual([]);
  });
  it('percent is by voters and 0 for an empty poll', () => {
    expect(votePercent(1, 3)).toBe(33);
    expect(votePercent(2, 3)).toBe(67);
    expect(votePercent(0, 0)).toBe(0);
  });
});

describe('pollInfoOf', () => {
  it('reads the shape of a stored poll and nothing else', () => {
    const poll = JSON.stringify({ v: 1, type: 'poll', question: 'q', options: ['a', 'b', 'c'], multi: true });
    expect(pollInfoOf(poll)).toEqual({ optionCount: 3, multi: true });
    expect(pollInfoOf(JSON.stringify({ v: 1, type: 'text', text: 'x' }))).toBeNull();
    expect(pollInfoOf('not json')).toBeNull();
    expect(pollInfoOf(null)).toBeNull();
    expect(pollInfoOf(JSON.stringify({ v: 1, type: 'poll', question: 'q', options: ['only'], multi: false }))).toBeNull();
  });
});

describe('buildPollDraft', () => {
  it('trims, drops empty options and accepts a valid poll', () => {
    expect(buildPollDraft('  Lunch? ', [' Pizza ', '', 'Sushi', '  '], false)).toEqual({
      question: 'Lunch?',
      options: ['Pizza', 'Sushi'],
      multi: false,
    });
  });
  it('refuses what cannot be sent', () => {
    expect(buildPollDraft('', ['a', 'b'], false)).toBeNull();
    expect(buildPollDraft('q', ['a', ' '], false)).toBeNull(); // only one real option
    expect(buildPollDraft('q', ['Same', 'same'], false)).toBeNull(); // duplicate options
    expect(buildPollDraft('q'.repeat(201), ['a', 'b'], false)).toBeNull();
    expect(buildPollDraft('q', ['a', 'x'.repeat(101)], false)).toBeNull();
    expect(buildPollDraft('q', Array.from({ length: 13 }, (_, i) => `o${i}`), false)).toBeNull();
  });
});
