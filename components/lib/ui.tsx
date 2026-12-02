import type { ComponentChildren } from 'preact';

import { badge, type Tone } from './tone';

/**
 * Only what the Swell UI kit has no element for: layout, stat tiles and the progress bar.
 * Every color, font and radius is one of the kit's global variables, so it follows the dashboard's theme.
 */
const CSS = `
.gmc { container-type: inline-size; display: flex; flex-direction: column; gap: 16px; overflow-wrap: anywhere;
  font: var(--swell-font-weight) var(--swell-font-size)/var(--swell-font-leading) var(--swell-font-family); color: var(--swell-color-foreground); }
.gmc-stack { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.gmc-stack.divided > * + * { border-top: var(--swell-border-width) solid var(--swell-color-border); padding-top: 16px; }
.gmc-row { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; }
/* A mark or a picture beside a column of text */
.gmc-media { display: flex; gap: 12px; align-items: flex-start; }
.gmc-media > .gmc-stack { flex: 1; min-width: 0; }
.gmc-stats { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
@container (min-width: 560px) { .gmc-stats { grid-template-columns: repeat(3, 1fr); } }
.gmc-stat { background: var(--swell-color-secondary-background); border-radius: var(--swell-border-radius); padding: 12px; display: flex; flex-direction: column; gap: 2px; }
.gmc-stat-value { font-size: 24px; font-weight: var(--swell-font-bold-weight); line-height: 1.2; }
.gmc-stat.ok .gmc-stat-value { color: var(--swell-color-success); }
.gmc-stat.bad .gmc-stat-value { color: var(--swell-color-danger); }
.gmc-stat.info .gmc-stat-value { color: var(--swell-color-accent); }
.gmc-bar { height: 8px; border-radius: 999px; background: var(--swell-color-secondary-background); border: var(--swell-border-width) solid var(--swell-color-border); overflow: hidden; }
.gmc-bar > span { display: block; height: 100%; background: var(--swell-color-accent); }
.gmc-bar.unknown > span { width: 30%; animation: gmc-slide var(--swell-motion-duration-loop) var(--swell-motion-easing) infinite alternate; }
@keyframes gmc-slide { from { margin-left: 0; } to { margin-left: 70%; } }
@media (prefers-reduced-motion: reduce) { .gmc-bar.unknown > span { animation: none; } }
`;

/** The component's root: the shared styles, then the content in a column. */
export function Root({ children }: { children: ComponentChildren }) {
  return (
    <div class="gmc">
      <style>{CSS}</style>
      {children}
    </div>
  );
}

/**
 * shortcut: @swell/swell-ui 0.1.3 types no click handler on <swell-button> or <swell-link> in Preact;
 * spread this (`{...click(fn)}`) until the kit's JSX types carry `onClick`.
 */
export const click = (handler: () => void) => ({ onClick: handler });

type Gap = 4 | 8 | 12 | 16 | 24;

/** A column with an even gap; `divided` puts a 1px rule, with the gap as padding, between the items. */
export function Stack({ gap, divided, as = 'div', children }: { gap: Gap; divided?: boolean; as?: 'div' | 'ul'; children: ComponentChildren }) {
  const Tag = as;
  return (
    <Tag class={divided ? 'gmc-stack divided' : 'gmc-stack'} style={{ gap }}>
      {children}
    </Tag>
  );
}

/** Quiet small text: hints, dates, counts. */
export function Muted({ role, children }: { role?: 'status'; children: ComponentChildren }) {
  return (
    <swell-text type="caption" variant="secondary" role={role}>
      {children}
    </swell-text>
  );
}

export function ExternalLink({ href, children }: { href: string; children: ComponentChildren }) {
  return (
    <swell-link href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <span slot="end" aria-hidden="true">
        ↗
      </span>
    </swell-link>
  );
}

export function Stat({ label, value, tone }: { label: string; value: number | null; tone: Tone }) {
  return (
    <div class={`gmc-stat ${tone}`}>
      <Muted>{label}</Muted>
      <span class="gmc-stat-value">{value === null ? '—' : value.toLocaleString('en-US')}</span>
    </div>
  );
}

/** A bar with a known total, or a moving one while the total is not known. */
export function Progress({ label, done, total }: { label: string; done: number; total: number | null }) {
  const known = total !== null && total > 0;
  const percent = known ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return (
    <Stack gap={4}>
      <div class="gmc-row" style={{ justifyContent: 'space-between' }}>
        <swell-text>{label}</swell-text>
        <Muted>{total === null ? done.toLocaleString('en-US') : `${done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}`}</Muted>
      </div>
      <div class={known ? 'gmc-bar' : 'gmc-bar unknown'} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={known ? total : undefined} aria-valuenow={known ? done : undefined}>
        <span style={known ? { width: `${percent}%` } : undefined} />
      </div>
    </Stack>
  );
}

/** One setup step: a number (or ✓ / ✕ after a check), a title, a description and the controls. */
export function Step(props: {
  number?: number;
  title: string;
  status: 'idle' | 'ok' | 'failed';
  problems: { id: string; message: string; help?: string }[];
  children: ComponentChildren;
}) {
  const mark = props.number === undefined ? null : props.status === 'ok' ? '✓' : props.status === 'failed' ? '✕' : String(props.number);
  return (
    <swell-card>
      <div class="gmc-media">
        {mark && (
          <swell-badge size="large" aria-hidden="true" {...badge(props.status === 'ok' ? 'ok' : props.status === 'failed' ? 'bad' : 'neutral')}>
            {mark}
          </swell-badge>
        )}
        <Stack gap={8}>
          <swell-text type="subheading">{props.title}</swell-text>
          {props.children}
          {props.problems.map((problem) => (
            <swell-status key={problem.id} type="danger">
              {problem.message}
              {problem.help && <Muted>{problem.help}</Muted>}
            </swell-status>
          ))}
        </Stack>
      </div>
    </swell-card>
  );
}
