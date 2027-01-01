/**
 * The segmentation that takes the edits of a mask when the server refuses them: a copy of the one
 * they were made in. An attempt that fails can leave it in the case without the edits. There it is a
 * segmentation like every other, and anybody can work in it. From then on it is not for these edits
 * any more: it is neither overwritten nor removed here.
 */
import { api, ApiError } from '@/lib/api/client';
import type { Segmentation } from '@/lib/api/types';
import { packMask, samePacked, type PackedMask } from '@/lib/masks/ops';
import { maskEdits } from './edits';
import { arrived, refusal, unsure, upload } from './uploads';

/** Remembered until the mask shows a stored version again, so that a further attempt goes on with the same copy and makes no second one. */
export interface Copy {
  /** As the server last described it */
  row: Segmentation | null;
  /** The edits it is known to hold. Without any it only repeats what the server has, under a name that promises more. */
  holds: PackedMask | null;
  /** Uploads to its present version whose answer never came. Any of them can have arrived, or still do. */
  sent: PackedMask[];
  /** One of them came after the server was last asked, so nobody knows what the copy holds */
  unknown: boolean;
  /** The segmentation the edits were made in was deleted, so this one began empty */
  alone: boolean;
  /** Name of another one that may be in the case without the edits: the answer to making it never came */
  lost: string | null;
}
export const noCopy = (): Copy => ({ row: null, holds: null, sent: [], unknown: false, alone: false, lost: null });
const forget = (copy: Copy): void => void Object.assign(copy, noCopy(), { lost: copy.lost });

/**
 * Asks the server what became of a copy. It is still ours when nobody drew in it, described it,
 * reviewed it or built a surface from it. An upload that arrived without an answer is found out here.
 */
async function lookAt(copy: Copy): Promise<'ours' | 'used' | 'gone'> {
  const made = copy.row!;
  let now: Segmentation;
  try {
    now = await api.segmentations.get(made.id);
  } catch (error) {
    if (refusal(error) !== 'deleted') throw error;
    return 'gone';
  }
  if (maskEdits.holds(made.id) || (['name', 'structure', 'color', 'review_status', 'mesh_id'] as const).some((key) => now[key] !== made[key])) return 'used';
  if (now.version !== made.version) {
    const mine = await arrived(made.id, now.version, copy.sent);
    if (!mine) return 'used';
    copy.holds = mine;
    copy.sent = [];
  }
  copy.row = now;
  copy.unknown = false;
  return 'ours';
}

/** Stores voxels as the newest version of the copy, which is made when there is none. */
export async function storeAsCopy(source: Segmentation, voxels: Uint8Array, copy: Copy): Promise<Segmentation> {
  if (copy.row && (await lookAt(copy)) !== 'ours') forget(copy);
  const earlier = copy.row;
  const made = earlier ?? (await makeCopy(source, copy));
  copy.row = made;
  const note = copy.alone ? `Edits to “${source.name}” (${source.method}), which was deleted before they were stored` : 'Edits that could not be added to the segmentation they were made in';
  try {
    copy.row = await upload(made.id, voxels, made.version, note, copy.sent);
  } catch (error) {
    copy.unknown ||= unsure(error);
    if (!earlier || refusal(error) === null) throw error;
    // Somebody changed or deleted it at this very moment.
    forget(copy);
    return storeAsCopy(source, voxels, copy);
  }
  copy.sent = [];
  copy.unknown = false;
  copy.holds = packMask(voxels);
  return copy.row;
}
/** A copy of a segmentation as the server has it. Where it was deleted, an empty one whose name says what the edits were made on. */
async function makeCopy(source: Segmentation, copy: Copy): Promise<Segmentation> {
  // The name the server gives a copy
  let name = `${source.name.slice(0, 193)} (copy)`;
  copy.alone = false;
  try {
    try {
      return await api.segmentations.duplicate(source.id);
    } catch (error) {
      if (refusal(error) !== 'deleted') throw error;
    }
    const { method, series_id, structure, color } = source;
    // What began otherwise than by hand has to go on saying so.
    const origin = method === 'manual' ? '' : method === 'edited' ? ' (edited)' : ` (${method}, edited)`;
    name = `${source.name.slice(0, 170)}${origin}`;
    copy.alone = true;
    const body = { series_id, name, structure, color };
    return await api.segmentations.create(source.case_id, { ...body, origin_id: source.id }).catch((error: unknown) => {
      // A server that does not know the origin counts the new one as drawn by hand. Its name says more than that.
      if (!(error instanceof ApiError && [404, 422].includes(error.status))) throw error;
      return api.segmentations.create(source.case_id, body);
    });
  } catch (error) {
    if (unsure(error)) copy.lost = name;
    throw error;
  }
}

/**
 * Takes a copy without the edits out of the case again. One that turns out to hold edits stays, and
 * so does one that somebody worked in. Returns the id of one that is not in the case any more.
 */
export async function removeCopy(copy: Copy): Promise<string | null> {
  if (!copy.row || (copy.holds && !copy.unknown)) return null;
  const { id } = copy.row;
  let state = await lookAt(copy);
  if (state === 'ours') {
    if (copy.holds) return null;
    await api.segmentations.remove(id, copy.row.version).catch(async (error: unknown) => {
      const why = refusal(error);
      // Somebody has stored something in it since it was looked at.
      if (typeof why === 'number') state = 'used';
      // Without an answer it can have worked all the same.
      else if (why !== 'deleted' && (!unsure(error) || (await lookAt(copy)) !== 'gone')) throw error;
    });
  }
  forget(copy);
  return state === 'used' ? null : id;
}
export const holdsAll = ({ holds }: Copy, voxels: Uint8Array): boolean => !!holds && samePacked(holds, packMask(voxels));

/** Adds to the reason of a failure what the attempts left in the case, so that nobody takes it for the edits. */
export function withLeftover(error: unknown, { row, holds, unknown, lost }: Copy): unknown {
  const left = [
    row && (unknown ? `“${row.name}” was made for them and is still in the case. The server did not say whether it holds them.`
      : holds ? `An earlier state of them is stored in “${row.name}”.`
      : `“${row.name}” was made for them and is still in the case, without them.`),
    lost && `A “${lost}” without them may be in the case.`,
  ].filter(Boolean);
  return left.length ? new Error([error instanceof Error ? error.message : '', ...left].filter(Boolean).join(' ')) : error;
}
