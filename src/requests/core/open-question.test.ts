import { describe, expect, it } from 'vitest';
import { openQuestionOf } from './open-question.ts';
import type { StoredPause } from './request-clock.ts';

const asked = new Date('2026-11-05T11:00:00Z');
const answered = new Date('2026-11-05T12:00:00Z');

function questionPause(messageId: string, endedAt: Date | null): StoredPause {
  return {
    kind: 'requester',
    startedAt: asked,
    endedAt,
    nextHearingDate: null,
    questionMessageId: messageId,
  };
}

const courtPause: StoredPause = {
  kind: 'court',
  startedAt: asked,
  endedAt: null,
  nextHearingDate: '2026-12-01',
  questionMessageId: null,
};

describe('openQuestionOf', () => {
  it('is the question that opened the open pause', () => {
    expect(
      openQuestionOf('open', [questionPause('q1', answered), questionPause('q2', null)]),
    ).toEqual({ messageId: 'q2', askedAt: asked });
  });

  it('is null with no pause, or once every question is answered', () => {
    expect(openQuestionOf('open', [])).toBeNull();
    expect(openQuestionOf('open', [questionPause('q1', answered)])).toBeNull();
  });

  it('is null for a court wait, which is not a question', () => {
    expect(openQuestionOf('open', [courtPause])).toBeNull();
  });

  it('is null unless the request is open, even with its question pause still open', () => {
    for (const state of ['waiting_triage', 'closed', 'rejected'] as const) {
      expect(openQuestionOf(state, [questionPause('q1', null)])).toBeNull();
    }
  });
});
