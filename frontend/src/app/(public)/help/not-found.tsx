import Link from 'next/link';
import { HelpNav } from '@/components/help/help-nav';
import { Article } from '@/components/shell/article';

/** The other topics stay at hand when an address is wrong. */
export default function NoSuchTopic() {
  return (
    <Article
      title="The user guide has no page at this address"
      intro={<p>The link may be incomplete, or the page was moved. Choose a topic from the list, or go to the <Link href="/help">overview</Link>.</p>}
      sections={[]}
      nav={<HelpNav />}
    />
  );
}
