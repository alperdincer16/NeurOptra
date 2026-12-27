import { ArrowLeft, ArrowRight } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { findTopic, helpTopics } from '@/components/help';
import { HelpNav } from '@/components/help/help-nav';
import { Article } from '@/components/shell/article';

interface Props { params: Promise<{ topic: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const topic = findTopic((await params).topic);
  return topic ? { title: `${topic.title}, user guide`, description: topic.summary } : { title: 'Page not found' };
}

export default async function HelpTopicPage({ params }: Props) {
  const topic = findTopic((await params).topic);
  if (!topic) notFound();
  const position = helpTopics.indexOf(topic);
  const [before, after] = [helpTopics[position - 1], helpTopics[position + 1]];
  return (
    <Article
      title={topic.title}
      intro={topic.intro}
      sections={topic.sections}
      nav={<HelpNav current={topic} />}
      footer={
        <nav aria-label="Next pages" className="mt-14 flex flex-wrap justify-between gap-4 border-t border-line pt-5">
          {before ? <Link href={`/help/${before.slug}`} className="inline-flex items-center gap-2 text-dim hover:text-text"><ArrowLeft size={15} aria-hidden />{before.title}</Link> : <span />}
          {after && <Link href={`/help/${after.slug}`} className="inline-flex items-center gap-2 text-dim hover:text-text">{after.title}<ArrowRight size={15} aria-hidden /></Link>}
        </nav>
      }
    />
  );
}
