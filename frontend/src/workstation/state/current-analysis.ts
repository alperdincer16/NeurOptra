/**
 * The analysis of a path, as long as it holds for what a step shows now. The results in
 * state/analysis.ts are kept by the id of the path alone, and a path keeps its id in the steps made
 * after it and in a branched plan. A result found there can therefore belong to another step or
 * plan, or to the path or the anatomy before the last change.
 */
import type { PlanStage, Trajectory } from '@/lib/api/types';
import { analysisKey, useAnalysis, withPresentNames, type TrajectoryAnalysis } from './analysis';
import { currentStage } from './plan';

/** Null until the path is analyzed as it is now, and for every step but the active one: only that one is analyzed. */
export function currentAnalysis(trajectory: Trajectory, stage: PlanStage): TrajectoryAnalysis | null {
  // Compared by the object and not by its id: the steps of a branched plan have the same ids.
  if (stage !== currentStage()) return null;
  const analysis = useAnalysis.getState().results[trajectory.id];
  // While a new result is computed, and when that fails, the store still carries the structures of the one before.
  return analysis?.status === 'ready' && analysis.key === analysisKey(trajectory, stage) ? withPresentNames(analysis) : null;
}
