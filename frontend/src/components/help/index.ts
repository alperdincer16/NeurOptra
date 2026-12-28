import type { HelpTopic } from './parts';
import { account } from './topics/account';
import { administration } from './topics/administration';
import { cases } from './topics/cases';
import { imaging } from './topics/imaging';
import { limitations } from './topics/limitations';
import { models } from './topics/models';
import { plans } from './topics/plans';
import { segmentation } from './topics/segmentation';
import { sharing } from './topics/sharing';
import { start } from './topics/start';
import { surgery } from './topics/surgery';
import { workstation } from './topics/workstation';

/** The user guide in reading order. */
export const helpGroups: { title: string; topics: HelpTopic[] }[] = [
  { title: 'Working with a case', topics: [start, cases, imaging, segmentation, models, workstation, surgery, plans, sharing] },
  { title: 'Account and institution', topics: [account, administration] },
  { title: 'Before you rely on a result', topics: [limitations] },
];
export const helpTopics: HelpTopic[] = helpGroups.flatMap((group) => group.topics);
export const findTopic = (slug: string): HelpTopic | undefined => helpTopics.find((topic) => topic.slug === slug);
