'use client';
import clsx from 'clsx';
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { CROSSINGS, EDIT, ENTRY, FRAMES, MODEL, NEAREST_VENTRICLE, PLAN, RINGS, SCALPS, TARGET, TIP, VIEW_BOX } from './slices';
import styles from './slice-stack.module.css';

/** Height of the figure, distance between its levels, and the right corner of the first frame. */
export const HEIGHT = 896;
export const LEVEL = 172;
export const CORNER = { x: 481.7, y: 94.2 };

const tissue = { ventricles: '#4f8fd8', thalamus: '#c98f7a', caudate: '#7fc97f', putamen: '#3fa796', pallidum: '#d9a836' };

/**
 * Five axial levels of one head and a straight path through them. The path draws itself once when
 * the figure scrolls into view. `annotated` adds the callouts and the lines that lead to the steps.
 */
export function SliceStack({ active = null, annotated = false, className }: { active?: number | null; annotated?: boolean; className?: string }) {
  const id = useId();
  const ref = useRef<SVGSVGElement>(null);
  const [phase, setPhase] = useState<'still' | 'armed' | 'drawn'>('still');

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let armed = false;
    const observer = new IntersectionObserver(([entry]) => {
      if (!armed) {
        armed = true;
        // Already on screen when the page opens: leave it as it is.
        if (entry.isIntersecting) observer.disconnect();
        else setPhase('armed');
      } else if (entry.isIntersecting) {
        setPhase('drawn');
        observer.disconnect();
      }
    }, { threshold: 0.35 });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <svg
      ref={ref}
      viewBox={VIEW_BOX}
      role="img"
      aria-labelledby={`${id}-title`}
      className={clsx('w-full overflow-visible', className, phase === 'armed' && styles.armed, phase === 'drawn' && styles.drawn)}
    >
      <title id={`${id}-title`}>
        Five axial levels of one head, crossed by a straight path from an entry on the scalp to a deep target. From top to bottom: an MRI slice, a model built from it, the model with one hemisphere moved aside, deep structures with the distance from the path to the ventricle, and the target with the length of the path.
      </title>
      <clipPath id={`${id}-head`}><path d={SCALPS[0]} /></clipPath>

      {[4, 3, 2, 1, 0].map((level) => (
        <g key={level}>
          <path
            d={FRAMES[level]}
            fillOpacity={0.78}
            className={clsx('fill-surface transition-colors duration-150', active === level ? 'stroke-accent' : 'stroke-line-strong')}
          />
          {annotated && <path d={`M${CORNER.x} ${CORNER.y + level * LEVEL}H560`} className={clsx('fill-none transition-colors duration-150 max-sm:hidden', active === level ? 'stroke-accent' : 'stroke-line-strong')} />}

          {level === 0 && (
            <>
              <g clipPath={`url(#${id}-head)`}>
                <image href="/landing/slice.webp" width="386" height="458" transform="matrix(0.57525 0.20404 -0.44943 0.26116 263.695 17.771)" />
              </g>
              <path d={SCALPS[0]} className="fill-none stroke-dim" />
            </>
          )}
          {level > 0 && <path d={SCALPS[level]} className="fill-none stroke-faint" />}

          {level === 1 && (
            <>
              {MODEL.layers.map((layer) => <path key={layer.slice(0, 16)} d={layer} strokeWidth="0.8" className="fill-surface stroke-faint" />)}
              <path d={MODEL.brain} strokeWidth="1.2" className="fill-surface stroke-text" />
              <path d={MODEL.white} strokeWidth="0.7" fillOpacity="0.14" fillRule="evenodd" className="fill-dim stroke-dim" />
            </>
          )}
          {level === 2 && (
            <>
              <path d={EDIT.left} strokeWidth="1.1" fillOpacity="0.1" className="fill-dim stroke-text" />
              <path d={EDIT.original} strokeWidth="0.8" strokeDasharray="2 3" className="fill-none stroke-faint" />
              <path d={EDIT.moved} strokeWidth="1.3" className="fill-accent-soft stroke-accent" />
              {EDIT.handles.map(([x, y]) => <rect key={`${x} ${y}`} x={x - 1.8} y={y - 1.8} width="3.6" height="3.6" className="fill-surface stroke-accent" />)}
            </>
          )}
          {level === 3 && (
            <>
              <path d={PLAN.white} strokeWidth="0.7" className="fill-none stroke-line-strong" />
              <path d={PLAN.brain} strokeWidth="1.1" className="fill-none stroke-text" />
              {(['putamen', 'pallidum', 'caudate', 'thalamus', 'ventricles'] as const).map((name) => name in PLAN && <path key={name} d={PLAN[name as keyof typeof PLAN]} fill={tissue[name]} fillOpacity="0.32" stroke={tissue[name]} />)}
            </>
          )}
          {level === 4 && (
            <>
              <path d={TARGET.white} strokeWidth="0.7" className="fill-none stroke-line-strong" />
              <path d={TARGET.brain} strokeWidth="1.1" className="fill-none stroke-text" />
              {(['putamen', 'pallidum', 'caudate', 'ventricles'] as const).map((name) => name in TARGET && <path key={name} d={TARGET[name as keyof typeof TARGET]} fill={tissue[name]} fillOpacity="0.32" stroke={tissue[name]} />)}
            </>
          )}

          <path d={RINGS[level]} strokeWidth="1.2" className={clsx('fill-accent-soft stroke-accent', styles.ring)} style={{ '--level': level } as CSSProperties} />
          <path
            d={`M${(level ? CROSSINGS[level - 1] : TIP).join(' ')}L${CROSSINGS[level].join(' ')}`}
            pathLength={1}
            strokeWidth="2.2"
            className={clsx('fill-none stroke-accent', styles.segment)}
            style={{ '--level': level } as CSSProperties}
          />
        </g>
      ))}

      <circle cx={ENTRY[0]} cy={ENTRY[1]} r="2.8" className="fill-accent" />
      <circle cx={CROSSINGS[4][0]} cy={CROSSINGS[4][1]} r="3.8" className="fill-accent" />
      {/* Callouts stand beside the contours, joined to what they describe. */}
      {annotated && (
        <g className="num text-[20px] xl:text-[12.5px]">
          <text x={ENTRY[0] + 13} y={ENTRY[1] - 8} className="fill-dim">Entry</text>

          <path d={`M${CROSSINGS[3].join(' ')}L${NEAREST_VENTRICLE.join(' ')}`} strokeWidth="1.6" className="fill-none stroke-warn" />
          <path d={`M${NEAREST_VENTRICLE.join(' ')}L150 706H0`} strokeWidth="0.9" className="fill-none stroke-warn" />
          <text x="0" y="699" className="fill-warn">11.7 mm</text>
          <text x="0" y="712" dominantBaseline="hanging" className="fill-warn">to ventricle</text>

          <path d={`M${CROSSINGS[4].join(' ')}L150 878H0`} strokeWidth="0.9" className="fill-none stroke-accent" />
          <text x="0" y="871" className="fill-accent">Target</text>
          <text x="0" y="884" dominantBaseline="hanging" className="fill-accent">97.5 mm deep</text>
        </g>
      )}
    </svg>
  );
}
