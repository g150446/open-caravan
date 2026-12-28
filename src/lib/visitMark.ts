import {legacyVisitMarks,visitMarks,type LegacyVisitMark,type VisitMark} from '../models';
import {dateKey} from './date';

export const markLabel: Record<VisitMark, string> = {初: '初診', 往: '往診', 注: '注射予定', 採: '採血予定'};
export const markClass: Record<VisitMark, string> = {初: 'first', 往: 'house', 注: 'injection', 採: 'blood-draw'};

type MarkFields = {mark?: unknown; marks?: unknown} | Record<string, unknown>;

export function storedVisitMarks({marks,mark}: MarkFields): VisitMark[] {
  if (Array.isArray(marks)) return [...new Set(marks.filter((m): m is VisitMark => visitMarks.includes(m)))];
  return legacyVisitMarks.filter(m => m === mark);
}

export function visibleVisitMarks(appointment: MarkFields & {startsAt: string},today: string): VisitMark[] {
  const marks = storedVisitMarks(appointment);
  const includeBloodDraw = dateKey(appointment.startsAt) >= today;
  return visitMarks.filter(m => marks.includes(m) && (m !== '採' || includeBloodDraw));
}

export function legacyVisitMark(marks: VisitMark[]): LegacyVisitMark {
  return marks.find(m => m !== '採') ?? '';
}

export function updateVisitMarks(input: {mark?: LegacyVisitMark; marks?: VisitMark[]},current: MarkFields = {}) {
  const existing = storedVisitMarks(current);
  const primary = legacyVisitMark(existing);
  if (input.marks !== undefined) return input.marks;
  if (input.mark === undefined || input.mark === primary) return existing;
  const remaining = existing.filter(m => m !== primary && m !== input.mark);
  return input.mark ? [input.mark,...remaining] : remaining;
}

export function visitMarkFields(marks: VisitMark[]) {
  return {marks,mark:legacyVisitMark(marks)};
}
