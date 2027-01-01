import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/client';
import type { Plan } from '@/lib/api/types';
import { removePlan, Unknown } from './remove-plan';

/** A stand-in for the server: the plans of a case. It refuses what the real one refuses (docs/API.md, section 11). */
const server = vi.hoisted(() => ({ plans: [] as Plan[], deletions: [] as string[], refusal: null as Error | null, unlisted: null as Error | null }));
vi.mock('@/lib/api/client', async (original) => {
  const actual = await original<typeof import('@/lib/api/client')>();
  const find = (id: string): Plan => {
    const plan = server.plans.find((p) => p.id === id);
    if (!plan) throw new actual.ApiError(404, 'not_found', 'Not found.');
    return plan;
  };
  const plans = {
    async list(caseId: string) {
      if (server.unlisted) throw server.unlisted;
      return server.plans.filter((p) => p.case_id === caseId).map((p) => ({ ...p }));
    },
    versions: async (id: string) => [{ revision: find(id).revision, created_at: new Date().toISOString(), created_by: { id: 'bob', full_name: 'Dr. Bob' }, stage_count: 4 }, { revision: 1, created_at: '', created_by: null, stage_count: 1 }],
    async remove(id: string, revision: number) {
      server.deletions.push(`${id} at ${revision}`);
      if (server.refusal) throw server.refusal;
      if (find(id).revision !== revision) throw new actual.ApiError(409, 'revision_conflict', 'Somebody else saved this plan in the meantime.');
      server.plans = server.plans.filter((p) => p.id !== id);
    },
  };
  return { ...actual, api: { plans } };
});

/** The questions a person is asked, and the answers */
const asked = vi.hoisted(() => ({ questions: [] as { title: string; body?: unknown }[], answers: [] as boolean[] }));
vi.mock('@/components/ui', () => ({
  confirm: async (question: { title: string; body?: unknown }) => {
    asked.questions.push(question);
    return asked.answers.shift();
  },
}));

const plan = (id: string, revision: number, name = 'Pterional'): Plan => ({ id, case_id: 'case', name, revision, stage_count: 4, updated_at: new Date().toISOString() }) as Plan;
let lists: string[][];
const remove = (seen: Plan) => removePlan(seen, (plans) => lists.push(plans.map((p) => `${p.id} at ${p.revision}`)));
beforeEach(() => {
  lists = [];
  Object.assign(server, { plans: [plan('a', 2), plan('b', 1)], deletions: [], refusal: null, unlisted: null });
  Object.assign(asked, { questions: [], answers: [] });
});

describe('deleting a plan', () => {
  it('says which revision the person has seen, and asks nothing when that is the current one', async () => {
    expect(await remove(plan('a', 2))).toBe(true);
    expect(server.deletions).toEqual(['a at 2']);
    expect(asked.questions).toEqual([]);
    expect(server.plans.map((p) => p.id)).toEqual(['b']);
  });

  it('asks again when somebody saved the plan since, and says who', async () => {
    server.plans = [plan('a', 5, 'Pterional, larger'), plan('b', 1)];
    asked.answers = [true];
    expect(await remove(plan('a', 2))).toBe(true);
    expect(server.deletions).toEqual(['a at 2', 'a at 5']);
    expect(lists).toEqual([['a at 5', 'b at 1']]);
    expect(asked.questions).toHaveLength(1);
    expect(asked.questions[0].title).toBe('“Pterional, larger” was changed');
    expect(asked.questions[0].body).toContain('Dr. Bob saved it just now');
    expect(asked.questions[0].body).toContain('4 steps');
  });

  it('leaves the plan alone when the person decides against it, and after each further save asks once more', async () => {
    server.plans = [plan('a', 5), plan('b', 1)];
    asked.answers = [false];
    expect(await remove(plan('a', 2))).toBe(false);
    expect(server.plans).toHaveLength(2);
    // The next try starts from the list that was handed over. Meanwhile, the plan has been saved again.
    server.plans[0] = plan('a', 6);
    asked.answers = [false];
    expect(await remove(plan('a', 5))).toBe(false);
    expect(server.deletions).toEqual(['a at 2', 'a at 5']);
    expect(server.plans).toHaveLength(2);
  });

  it('is done when somebody else has deleted the plan', async () => {
    server.plans = [plan('b', 1)];
    expect(await remove(plan('a', 2))).toBe(true);
    expect(lists).toEqual([['b at 1']]);
    expect(asked.questions).toEqual([]);
  });

  it.each([[0, 'network'], [502, 'http_502']])('says that nobody knows when there is no answer (%i) and no list either', async (status, code) => {
    server.refusal = new ApiError(status, code, 'The server cannot be reached.');
    server.unlisted = server.refusal;
    await expect(remove(plan('a', 2))).rejects.toThrow(new Unknown('the plan was deleted'));
    expect(new Unknown('the plan was deleted').message).toBe('It is not known whether the plan was deleted. Look at the list when the connection is back.');
    expect([server.deletions, lists, asked.questions]).toEqual([['a at 2'], [], []]);
  });

  it('is certain that a plan which was saved since is still there, also without the list', async () => {
    server.plans = [plan('a', 5)];
    server.unlisted = new ApiError(0, 'network', 'The server cannot be reached.');
    await expect(remove(plan('a', 2))).rejects.toBe(server.unlisted);
  });

  it('passes on every other refusal', async () => {
    server.refusal = new ApiError(403, 'case_archived', 'This case is archived. Move it back to active to change it.');
    await expect(remove(plan('a', 2))).rejects.toThrow('This case is archived');
    expect(server.plans).toHaveLength(2);
  });
});
