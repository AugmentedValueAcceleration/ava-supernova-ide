import { useEffect, useRef, useState } from 'react';
import { saveStepProgress, saveLessonComplete, saveWarmUpAnswer } from '../lib/learning-store';
import { getSidecar } from '../lib/sidecar';
import { getLocale, t, tt, useLocale } from '../lib/i18n';
import {
  countedSteps, hasSecondGo, isExactAnswer, isTypedPrediction, lessonScore, resumeIndex, sameOption, shuffledOptions, stepMode, stepRubric,
  type GradeResult, type WarmUpItem,
} from '@ava/core/learning';
import { AskAva, AskAvaButton } from './AskAva';
import { LessonLine, LessonText } from './LessonText';

// Minimal local mirror of DashboardLessonStep (extension's
// dashboard-message-types.ts). The IDE's lesson/module objects are loosely
// typed (any[]); the player reads steps defensively against this shape.
export interface LessonStep {
  id: string;
  teach: string;
  interaction: {
    kind: 'choice' | 'free_text' | 'code' | 'predict';
    prompt: string;
    options?: string[];
    answer?: string;
    evaluation?: string;
    starter?: string;
  };
  feedback?: { correct: string; incorrect: string };
  status: string;
  attempts?: number;
  last_attempt?: string | null;
}

export interface PlayableLesson {
  id: string;
  title: string;
  type?: string;
  status?: string;
  score?: number | null;
  steps?: LessonStep[];
}

type StepResult = { status: 'attempted' | 'mastered'; lastAttempt: string | null; goes: number };

interface Props {
  lesson: PlayableLesson;
  /** When set, step progress + completion are written to the local-first
   *  learning store (~/.ava/learning.json — the same file @ava/core and the
   *  CLI use), so returning resumes and Ava sees it. Omitted for the sample. */
  curriculumId?: string;
  /** Called with the refreshed curriculums after every saved step, so closing
   *  a lesson half way and opening it again resumes where it was left. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onSaved?: (curricula: any[]) => void;
  /** Set when these are warm-up questions from finished lessons, in the same
   *  order as the steps. They are recorded on those lessons, not as a new one. */
  warmUp?: WarmUpItem[];
  onClose: () => void;
}

/**
 * LessonPlayer — plays a lesson as an interactive teach→do→check loop, one
 * step at a time, as cards. A bite of teaching, the learner does something,
 * immediate feedback, advance.
 *
 * Deterministic steps (choice / predict) are checked locally against the
 * step's `answer`. Open steps (free_text / code) have no single right answer —
 * the player shows the learner what a strong answer contains (the `evaluation`
 * rubric) and lets them self-check.
 *
 * IDE inline-style idiom — mirrors the extension's LessonPlayer design.
 */
export function LessonPlayer({ lesson, curriculumId, warmUp, onSaved, onClose }: Props) {
  useLocale();
  const steps = lesson.steps ?? [];
  // Resume at the first step not yet mastered — pick up where you left off.
  const [i, setI] = useState(() => resumeIndex(steps));
  const [done, setDone] = useState(false);
  // When this sitting began. Nothing else measures lesson time: core's
  // trackTime needs `started_at`, which only the Ava-taught path sets, so a
  // course done entirely here showed 0 hours on its certificate.
  const [openedAt] = useState(() => Date.now());
  // What the lesson came to, kept so the finish screen can say it. A
  // congratulations screen that cannot tell you how you did is the same
  // participation trophy the hardcoded 100 was.
  const [result, setResult] = useState<{ mastered: number; total: number } | null>(null);
  // What each step actually came to, so the lesson can be scored on it.
  //
  // Seeded from the steps' own statuses rather than starting empty: a lesson
  // resumed at step 7 must be scored on all of it, not on the three steps
  // done in this sitting.
  const [outcomes, setOutcomes] = useState<Record<string, StepResult['status']>>(() => {
    const seed: Record<string, StepResult['status']> = {};
    for (const s of steps) {
      if (s.status === 'mastered' || s.status === 'attempted') seed[s.id] = s.status;
    }
    return seed;
  });

  if (steps.length === 0) {
    return (
      <div>
        <BackBar onClose={onClose} title={lesson.title} progress="" />
        <div style={{
          borderRadius: 10, border: '1px solid color-mix(in srgb, var(--accent) 12%, transparent)',
          background: 'rgba(26,16,40,0.4)', padding: 24, textAlign: 'center',
        }}>
          <p style={{ fontSize: 13, color: '#a6adc8', margin: 0 }}>
            {tt('ext.lesson.not_written', "This lesson isn't written yet.")}
          </p>
          <p style={{ fontSize: 11, color: '#6c7086', marginTop: 8 }}>
            {tt('ext.lesson.not_written_hint', "Ask Ava to teach it and she'll write it, ready to do here one step at a time.")}
          </p>
        </div>
      </div>
    );
  }

  if (done) {
    return (
      <div>
        <BackBar onClose={onClose} title={lesson.title} progress="" />
        <div style={{
          borderRadius: 14,
          border: '1px solid rgba(52,211,153,0.3)',
          background: 'linear-gradient(135deg, rgba(52,211,153,0.06), color-mix(in srgb, var(--accent) 5%, transparent))',
          padding: 32, textAlign: 'center',
        }}>
          <div style={{
            margin: '0 auto 16px', width: 56, height: 56, borderRadius: '50%',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'rgba(52,211,153,0.12)', fontSize: 26, color: '#34d399',
          }}>&#10003;</div>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: '#fff', margin: 0 }}>{tt('ext.lesson.you_did_it', 'You did it')}</h2>
          <p style={{ fontSize: 13, color: '#a6adc8', marginTop: 8 }}>
            {warmUp
              ? tt('ext.lesson.warm_up_done', 'Warm-up done. Ready when you are.')
              : tt('ext.lesson.finished', "You worked through every step yourself. That's the skill, not the reading.")}
          </p>
          {/* What it came to. This feeds the course score, and the course score
              is what a certificate states, so saying it here is also saying
              what the certificate will claim. */}
          {result && (
            <p style={{ fontSize: 12, color: '#6c7086', marginTop: 12 }}>
              {result.mastered === result.total
                ? tt('ext.lesson.all_mastered', 'Every step mastered.')
                : `${result.mastered}/${result.total} ${tt('ext.lesson.steps_mastered', 'steps mastered')} — ${tt('ext.lesson.revisit_hint', 'the rest are worth another look.')}`}
            </p>
          )}
          <button
            onClick={onClose}
            style={{
              marginTop: 20, borderRadius: 10, border: 'none',
              background: 'linear-gradient(135deg, var(--accent), #7c3aed)', color: '#fff',
              padding: '8px 16px', fontSize: 13, fontWeight: 500, cursor: 'pointer',
            }}
          >
            {tt('ext.lesson.back_to_course', 'Back to course')}
          </button>
        </div>
      </div>
    );
  }

  const step = steps[i];
  const handleStepDone = (result: StepResult) => {
    if (curriculumId && warmUp) {
      void saveWarmUpAnswer(curriculumId, warmUp, i, result.status, result.lastAttempt).then((c) => { if (c.length) onSaved?.(c); });
    } else if (curriculumId) {
      void saveStepProgress(curriculumId, lesson.id, step.id, result.status, result.lastAttempt, result.goes).then((c) => { if (c.length) onSaved?.(c); });
    }
    const settled = { ...outcomes, [step.id]: result.status };
    setOutcomes(settled);
    if (i + 1 >= steps.length) {
      // The score is what they MASTERED, not the fact they reached the end.
      //
      // This was hardcoded to 100. Every lesson therefore reported a perfect
      // score, and since a certificate averages lesson scores, someone could
      // be graded weak on every open answer, press Move on each time, and
      // finish with a 100% certificate. The machinery was sound; the number
      // going into it was invented.
      //
      // A step whose own choices are wrong is our mistake, so it is left out
      // of both sides of the sum.
      const played = steps.map((s) => ({ ...s, status: settled[s.id] ?? s.status }));
      const counted = countedSteps(played);
      const mastered = counted.filter((s) => s.status === 'mastered').length;
      const score = lessonScore(played);
      const minutes = Math.round((Date.now() - openedAt) / 60000);
      if (curriculumId && !warmUp) void saveLessonComplete(curriculumId, lesson.id, score, minutes).then((c) => { if (c.length) onSaved?.(c); });
      setResult(counted.length > 0 ? { mastered, total: counted.length } : null);
      setDone(true);
    } else {
      setI(i + 1);
    }
  };

  return (
    <div>
      <BackBar onClose={onClose} title={lesson.title} progress={`${i + 1} / ${steps.length}`} />

      {/* Progress dots */}
      <div style={{ display: 'flex', gap: 6, marginBottom: 16 }}>
        {steps.map((_, k) => (
          <div
            key={k}
            style={{
              height: 4, flex: 1, borderRadius: 999, transition: 'background 0.2s',
              background: k < i ? 'var(--accent)' : k === i ? '#7c3aed' : 'rgba(49,34,68,0.6)',
            }}
          />
        ))}
      </div>

      <StepCard key={step.id} step={step} lessonTitle={lesson.title} onDone={handleStepDone} />
    </div>
  );
}

function StepCard({ step, lessonTitle, onDone }: { step: LessonStep; lessonTitle: string; onDone: (r: StepResult) => void }) {
  const kind = step.interaction.kind;
  const [picked, setPicked] = useState<string | null>(null);
  // Drawn once when the card opens, so nothing moves under their finger.
  const [options] = useState(() => shuffledOptions(step));
  // A first wrong pick, crossed out while they have a second go.
  const [ruledOut, setRuledOut] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [why, setWhy] = useState<string | null>(null);
  // Checks on a typed answer. A second click counts itself.
  const goes = useRef(0);
  const [text, setText] = useState(step.last_attempt ?? step.interaction.starter ?? '');
  const [revealed, setRevealed] = useState(false);
  const [grading, setGrading] = useState(false);
  const [grade, setGrade] = useState<GradeResult | null>(null);
  const [gradeError, setGradeError] = useState<string | null>(null);

  const mode = stepMode(step);
  // A choice or prediction that came with no options is typed instead, and
  // marked against the course's own answer. Until 23 Dec 2026 it drew nothing
  // to click or type and Continue never lit up, so the lesson was stuck.
  const typed = isTypedPrediction(step);
  // The course's own mistake: none of the choices is the answer. Played and
  // explained, never marked wrong.
  const faulty = mode === 'faulty';
  const hasOptions = (step.interaction.options?.length ?? 0) > 0;
  const [answerShown, setAnswerShown] = useState(false);
  const [asking, setAsking] = useState(false);
  const isDeterministic = mode !== 'write';
  const correct = isDeterministic && picked !== null && sameOption(picked, step.interaction.answer ?? '');
  // No rubric means there is nothing to grade against. The step still plays,
  // self-checked, and no request is sent — spending a credit to be told the
  // course is missing something is the learner paying for our gap.
  const rubric = stepRubric(step);
  const gradable = !isDeterministic && rubric.length > 0;

  // A reply can arrive after they have moved on; the card is gone by then.
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const about = {
    teach: step.teach, prompt: step.interaction.prompt, options: step.interaction.options ?? [],
    answer: step.interaction.answer ?? '', lessonTitle, locale: getLocale(),
  };
  const coach = (want: 'hint' | 'why', opt: string) => {
    void getSidecar().coachStep(step.id, { ...about, want, picked: opt }).then((said) => { if (said && live.current) (want === 'hint' ? setHint : setWhy)(said); });
  };
  // Wrong the first time earns a hint and a second go; the answer comes after
  // that. The course's own explanation usually gives it away, so it waits.
  const choose = (opt: string) => {
    const right = sameOption(opt, step.interaction.answer ?? '');
    if (!right && ruledOut === null && hasSecondGo(step)) {
      setRuledOut(opt);
      coach('hint', opt);
      return;
    }
    setPicked(opt);
    if (!right && !faulty && !step.feedback?.incorrect?.trim()) coach('why', opt);
  };

  async function askForGrade() {
    goes.current += 1;
    // Right word for word needs no model, and neither does a single wrong
    // character, which the grader would refuse as "no answer".
    if (typed && (isExactAnswer(text, step.interaction.answer ?? '') || text.trim().length < 2)) {
      const right = isExactAnswer(text, step.interaction.answer ?? '');
      setGrade({ verdict: right ? 'strong' : 'weak', met: [], missing: [], feedback: right ? (step.feedback?.correct ?? '') : '', mastered: right });
      setGradeError(null);
      return;
    }
    setGrading(true);
    setGrade(null);
    setGradeError(null);
    // Graded on the model the user chose, by the sidecar, which is the only
    // place holding both the selection and the keys.
    const outcome = await getSidecar().gradeOpenAnswer({
      stepId: step.id,
      kind: kind === 'code' ? 'code' : 'free_text',
      prompt: step.interaction.prompt,
      rubric,
      answer: text,
      starter: step.interaction.starter,
      lessonTitle,
      locale: getLocale(),
    });
    setGrading(false);
    if (outcome.ok) {
      setGrade(outcome.result);
      return;
    }
    // A missing rubric is the COURSE's gap, and saying so is the honest
    // answer. Anything else is ours, and the learner's answer is untouched
    // either way — neither is a reason to mark them down.
    setGradeError(
      outcome.reason === 'no_rubric'
        ? tt('ext.lesson.no_rubric', 'This step has no marking guide yet, so it cannot be graded. That is the course to fix, not your answer.')
        : gradeFailed(outcome.reason, outcome.error),
    );
  }

  return (
    <div style={{
      borderRadius: 14, border: '1px solid color-mix(in srgb, var(--accent) 12%, transparent)',
      background: 'rgba(26,16,40,0.6)', padding: 20,
    }}>
      {/* Teach */}
      <LessonText text={step.teach} style={{ fontSize: 13, lineHeight: 1.6, color: '#fff' }} />

      {/* Do */}
      <div style={{
        marginTop: 16, borderRadius: 10, border: '1px solid color-mix(in srgb, var(--accent) 12%, transparent)',
        background: 'rgba(17,17,27,0.4)', padding: 12,
      }}>
        <LessonText text={step.interaction.prompt} style={{ marginBottom: 10, fontSize: 12, lineHeight: 1.6, fontWeight: 500, color: '#a6adc8' }} />

        {/* choice / predict — option buttons, checked locally */}
        {isDeterministic && hasOptions && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {options.map((opt) => {
              const isPicked = picked === opt;
              const showRight = picked !== null && !faulty && sameOption(opt, step.interaction.answer ?? '');
              const showWrong = (isPicked && !correct && !faulty) || ruledOut === opt;
              return (
                <button
                  key={opt}
                  disabled={picked !== null || ruledOut === opt}
                  onClick={() => choose(opt)}
                  style={{
                    borderRadius: 10, padding: '8px 12px', textAlign: 'left', fontSize: 12,
                    transition: 'all 0.15s', cursor: picked !== null ? 'default' : 'pointer',
                    color: '#fff',
                    border: `1px solid ${showRight ? '#34d399' : showWrong ? '#f87171' : isPicked ? 'var(--accent)' : 'color-mix(in srgb, var(--accent) 12%, transparent)'}`,
                    background: showRight ? 'rgba(52,211,153,0.08)' : showWrong ? 'rgba(248,113,113,0.08)' : 'transparent',
                  }}
                >
                  <LessonLine text={opt} />
                </button>
              );
            })}
          </div>
        )}

        {/* free_text — a real answer the learner writes */}
        {(kind === 'free_text' || typed) && (
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={typed ? tt('ext.lesson.prediction_ph', 'Your prediction…') : tt('ext.lesson.answer_ph', 'Your answer…')}
            rows={typed ? 2 : 3}
            disabled={answerShown}
            style={{
              width: '100%', resize: 'vertical', borderRadius: 10,
              border: '1px solid color-mix(in srgb, var(--accent) 12%, transparent)', background: 'rgba(17,17,27,0.6)',
              padding: 10, fontSize: 12, color: '#fff', outline: 'none', boxSizing: 'border-box',
              fontFamily: 'inherit',
            }}
          />
        )}

        {/* code — write + (soon) run real code */}
        {kind === 'code' && (
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
            rows={6}
            style={{
              width: '100%', resize: 'vertical', borderRadius: 10,
              border: '1px solid color-mix(in srgb, var(--accent) 12%, transparent)', background: '#11111b',
              padding: 10, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: 11, lineHeight: 1.6, color: '#cdd6f4', outline: 'none', boxSizing: 'border-box',
            }}
          />
        )}
      </div>

      {/* A second go: what to do now, and Ava's hint when it arrives. */}
      {ruledOut !== null && picked === null && (
        <div style={{ marginTop: 12 }} aria-live="polite">
          <p style={{ margin: 0, fontSize: 12, lineHeight: 1.6, color: '#a6adc8' }}>
            {tt('ext.lesson.second_go', 'Not that one. Take another look and have a second go.')}
          </p>
          {hint && (
            <div style={{
              marginTop: 8, borderRadius: 10, border: '1px solid color-mix(in srgb, var(--accent) 20%, transparent)',
              background: 'color-mix(in srgb, var(--accent) 5%, transparent)', padding: 12,
            }}>
              <p style={{ margin: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, color: 'var(--accent)' }}>{tt('ext.lesson.hint', 'Hint')}</p>
              <LessonText text={hint} style={{ marginTop: 4, fontSize: 12, lineHeight: 1.6, color: '#fff' }} />
            </div>
          )}
        </div>
      )}

      {/* Feedback */}
      {isDeterministic && !faulty && picked !== null && (
        <LessonText
          style={{ marginTop: 12, fontSize: 12, lineHeight: 1.6, color: correct ? '#34d399' : '#f87171' }}
          text={correct
            ? (step.feedback?.correct || tt('ext.lesson.right', 'Right.'))
            : (step.feedback?.incorrect || why || t('ext.lesson.not_quite', { answer: step.interaction.answer ?? '' }))}
        />
      )}
      {grading && (
        <p style={{ marginTop: 12, fontSize: 12, color: '#6c7086' }}>{tt('ext.lesson.grading', 'Reading your answer…')}</p>
      )}
      {!grading && grade && (
        <div style={{
          marginTop: 12, borderRadius: 10, padding: 12,
          border: `1px solid ${grade.verdict === 'strong' ? 'rgba(52,211,153,0.3)' : grade.verdict === 'partial' ? 'rgba(251,191,36,0.3)' : 'rgba(248,113,113,0.3)'}`,
          background: grade.verdict === 'strong' ? 'rgba(52,211,153,0.06)' : grade.verdict === 'partial' ? 'rgba(251,191,36,0.06)' : 'rgba(248,113,113,0.06)',
        }}>
          <p style={{
            margin: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5,
            color: grade.verdict === 'strong' ? '#34d399' : grade.verdict === 'partial' ? '#fbbf24' : '#f87171',
          }}>
            {grade.verdict === 'strong' ? tt('ext.lesson.verdict_strong', 'That holds up')
              : grade.verdict === 'partial' ? tt('ext.lesson.verdict_partial', 'Part of the way there')
                : tt('ext.lesson.verdict_weak', 'Not yet')}
          </p>
          {grade.feedback && (
            <LessonText text={grade.feedback} style={{ marginTop: 4, fontSize: 12, lineHeight: 1.6, color: '#cdd6f4' }} />
          )}
          {grade.met.length > 0 && (
            <ul style={{ margin: '8px 0 0 0', padding: 0, listStyle: 'none' }}>
              {grade.met.map((m, k) => (
                <li key={`met-${k}`} style={{ fontSize: 11, lineHeight: 1.6, color: '#a6adc8' }}>
                  <span style={{ color: '#34d399' }}>{'\u2713'}</span> <LessonLine text={m} />
                </li>
              ))}
            </ul>
          )}
          {grade.missing.length > 0 && (
            <ul style={{ margin: '8px 0 0 0', padding: 0, listStyle: 'none' }}>
              {grade.missing.map((m, k) => (
                <li key={`missing-${k}`} style={{ fontSize: 11, lineHeight: 1.6, color: '#a6adc8' }}>
                  <span style={{ color: '#fbbf24' }}>{'\u2192'}</span> <LessonLine text={m} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!grading && gradeError && (
        <p style={{ marginTop: 12, fontSize: 12, lineHeight: 1.6, color: '#f87171' }}>{gradeError}</p>
      )}
      {/* No rubric to grade against, so the best the player can do is let them
          move on. Never silently mastered. */}
      {!isDeterministic && !gradable && revealed && (
        <p style={{ marginTop: 12, fontSize: 12, lineHeight: 1.6, color: '#6c7086' }}>
          {tt('ext.lesson.self_check', 'This step has no marking guide yet, so it is yours to judge. Read it back against what the step asked for.')}
        </p>
      )}
      {/* The rubric sits ALONGSIDE the verdict, not instead of it: the learner
          should see what was asked of them next to what they were told. */}
      {/* Not for a typed prediction: its marking guide IS the answer. */}
      {!isDeterministic && !typed && (grade || gradeError) && step.interaction.evaluation && (
        <div style={{
          marginTop: 12, borderRadius: 10, border: '1px solid color-mix(in srgb, var(--accent) 20%, transparent)',
          background: 'color-mix(in srgb, var(--accent) 5%, transparent)', padding: 12,
        }}>
          <p style={{ margin: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, color: 'var(--accent)' }}>
            {tt('ext.lesson.strong_answer', 'What a strong answer has')}
          </p>
          <LessonText text={step.interaction.evaluation} style={{ marginTop: 4, fontSize: 12, lineHeight: 1.6, color: '#a6adc8' }} />
        </div>
      )}

      {/* Our mistake, said plainly, with what they came for: the answer. */}
      {faulty && (picked !== null || !hasOptions) && (
        <p style={{ marginTop: 12, fontSize: 12, lineHeight: 1.6, color: '#a6adc8' }}>
          {tt('ext.lesson.faulty', "The right answer is missing from these choices. That's our mistake, so this step doesn't count towards your score.")}
        </p>
      )}
      {((faulty && (picked !== null || !hasOptions)) || answerShown) && step.interaction.answer?.trim() && (
        <div style={{
          marginTop: 12, borderRadius: 10, border: '1px solid color-mix(in srgb, var(--accent) 20%, transparent)',
          background: 'color-mix(in srgb, var(--accent) 5%, transparent)', padding: 12,
        }}>
          <p style={{ margin: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, color: 'var(--accent)' }}>
            {tt('ext.lesson.the_answer', 'The answer')}
          </p>
          <LessonText text={step.interaction.answer} style={{ marginTop: 4, fontSize: 12, lineHeight: 1.6, color: '#fff' }} />
          {(step.feedback?.correct || step.feedback?.incorrect) && (
            <LessonText
              style={{ marginTop: 4, fontSize: 12, lineHeight: 1.6, color: '#a6adc8' }}
              text={faulty ? step.feedback.correct || step.feedback.incorrect : step.feedback.incorrect || step.feedback.correct}
            />
          )}
        </div>
      )}

      {/* Asking never changes the mark, and until the answer is showing she won't say it. */}
      {asking && (
        <AskAva ask={(question, before) => getSidecar().coachStep(step.id, {
          ...about, want: 'ask', question, before, evaluation: typed ? '' : step.interaction.evaluation ?? '',
          answered: picked !== null || answerShown || !!grade?.mastered,
          picked: picked ?? ruledOut ?? (isDeterministic || text === step.interaction.starter ? '' : text),
        })} />
      )}

      {/* Action */}
      <div style={{ marginTop: 16, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <AskAvaButton open={asking} onClick={() => setAsking((v) => !v)} />
        {isDeterministic ? (
          <ActionButton
            disabled={picked === null && hasOptions}
            onClick={() => onDone({ status: correct ? 'mastered' : 'attempted', lastAttempt: picked, goes: ruledOut ? 2 : 1 })}
            label={tt('ext.lesson.continue', 'Continue')}
          />
        ) : grade?.mastered ? (
          /* Mastery comes from the verdict, never from pressing Continue. */
          <ActionButton
            disabled={false}
            onClick={() => onDone({ status: 'mastered', lastAttempt: text, goes: goes.current })}
            label={tt('ext.lesson.continue', 'Continue')}
          />
        ) : answerShown ? (
          /* They asked to see it, so it is not mastered yet. */
          <ActionButton
            disabled={false}
            onClick={() => onDone({ status: 'attempted', lastAttempt: text, goes: Math.max(1, goes.current) })}
            label={tt('ext.lesson.continue', 'Continue')}
          />
        ) : grade || gradeError ? (
          /* Graded short, or grading failed. Another go is the useful default,
             and moving on is allowed — it records what it actually was,
             which is attempted, so the course cannot complete on it. */
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              onClick={() => (typed ? setAnswerShown(true) : onDone({ status: 'attempted', lastAttempt: text, goes: Math.max(1, goes.current) }))}
              style={{
                borderRadius: 10, border: '1px solid color-mix(in srgb, var(--accent) 20%, transparent)',
                background: 'transparent', color: '#a6adc8', padding: '8px 16px',
                fontSize: 12, fontWeight: 500, cursor: 'pointer',
              }}
            >
              {typed ? tt('ext.lesson.show_answer', 'Show me the answer') : tt('ext.lesson.move_on', 'Move on')}
            </button>
            <ActionButton
              disabled={text.trim().length === 0}
              onClick={() => void askForGrade()}
              label={tt('ext.lesson.try_again', 'Try again')}
            />
          </div>
        ) : !gradable && revealed ? (
          /* No rubric, so nothing graded it. Attempted, not mastered: a step
             nobody could check must not count towards a certificate. */
          <ActionButton
            disabled={false}
            onClick={() => onDone({ status: 'attempted', lastAttempt: text, goes: Math.max(1, goes.current) })}
            label={tt('ext.lesson.continue', 'Continue')}
          />
        ) : (
          <ActionButton
            disabled={text.trim().length === 0 || grading}
            onClick={() => (gradable ? void askForGrade() : setRevealed(true))}
            label={grading ? tt('ext.lesson.checking', 'Checking…') : tt('ext.lesson.check', 'Check')}
          />
        )}
      </div>
    </div>
  );
}

function ActionButton({ disabled, onClick, label }: { disabled: boolean; onClick: () => void; label: string }) {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      style={{
        borderRadius: 10, border: 'none',
        background: 'linear-gradient(135deg, var(--accent), #7c3aed)', color: '#fff',
        padding: '6px 16px', fontSize: 12, fontWeight: 500,
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.3 : 1,
        transition: 'opacity 0.15s',
      }}
    >
      {label}
    </button>
  );
}

/** Why grading failed, in their language. A provider's own words are kept after ours: "quota exceeded" is worth knowing. */
function gradeFailed(reason?: string, detail?: string): string {
  if (reason === 'no_model') return tt('ext.lesson.no_model', 'No model is chosen yet, so this cannot be marked. Pick one, or add a key in Settings. Your answer is untouched.');
  const said = tt('ext.lesson.grade_failed', 'Grading did not come back. Your answer is untouched.');
  return detail && !reason ? `${said} (${detail})` : said;
}

function BackBar({ onClose, title, progress }: { onClose: () => void; title: string; progress: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
      <button
        onClick={onClose}
        style={{ background: 'transparent', border: 'none', cursor: 'pointer', fontSize: 12, color: '#6c7086', padding: 0 }}
        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = '#fff'; }}
        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = '#6c7086'; }}
      >
        &larr; {title}
      </button>
      {progress && <span style={{ fontSize: 10, fontWeight: 500, color: '#6c7086' }}>{progress}</span>}
    </div>
  );
}

// A built-in sample so the interactive player can be tried with zero setup —
// the "Anatomy of a Good Prompt" lesson, authored as the teach→do→check loop.
export const SAMPLE_LESSON: PlayableLesson = {
  id: 'sample-anatomy-prompt',
  title: 'The Anatomy of a Good Prompt',
  type: 'concept',
  status: 'not_started',
  score: null,
  steps: [
    {
      id: 's1',
      teach: 'A prompt with no context makes Ava guess. With context, she can actually act. Feel the difference first.',
      interaction: {
        kind: 'choice',
        prompt: 'Which prompt can Ava act on without guessing?',
        options: ['write me an email', 'write me an email apologising to a client for a late delivery'],
        answer: 'write me an email apologising to a client for a late delivery',
      },
      feedback: {
        correct: "Right — context kills the guessing. With the first she's guessing who, why and what tone.",
        incorrect: 'The second — context tells her who, why and what tone, so she isn\'t guessing.',
      },
      status: 'not_started', attempts: 0, last_attempt: null,
    },
    {
      id: 's2',
      teach: 'Context sets the scene. The task says what to actually do with it. Your turn.',
      interaction: {
        kind: 'free_text',
        prompt: "Context: you're a freelancer and a client ghosted you on an invoice. Write the task — what do you want Ava to do?",
        evaluation: "A clear task with an action verb, e.g. 'write a firm but friendly follow-up'. Sharper if it names the tone or the outcome.",
      },
      status: 'not_started', attempts: 0, last_attempt: null,
    },
    {
      id: 's3',
      teach: 'Last part: constraints — length, tone, format. This turns a decent answer into a usable one.',
      interaction: {
        kind: 'free_text',
        prompt: 'Add a constraint to your invoice email.',
        evaluation: "A concrete constraint Ava can act on — a length ('under 80 words'), a tone, or a format. Vague ones like 'make it good' don't count.",
      },
      status: 'not_started', attempts: 0, last_attempt: null,
    },
    {
      id: 's4',
      teach: 'Now put all three together — on something real to you. This is the skill.',
      interaction: {
        kind: 'free_text',
        prompt: "Write a complete prompt — context, task, constraint — for something you're actually dealing with this week.",
        evaluation: 'Has all three parts: context (the situation), a clear task (action verb), and at least one constraint (length / tone / format), applied to a real situation.',
      },
      status: 'not_started', attempts: 0, last_attempt: null,
    },
  ],
};
