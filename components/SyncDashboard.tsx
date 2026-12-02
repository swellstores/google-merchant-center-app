import type { ComponentProps } from '@swell/apps-sdk/components';
import { useEffect, useRef, useState } from 'preact/hooks';
import { callRoute } from './lib/api';
import { dashboardModel, POLL_MS, type DashboardView } from './lib/dashboard';
import { badge, status } from './lib/tone';
import { click, ExternalLink, Muted, Progress, Root, Stack, Stat } from './lib/ui';

export const config = { description: 'Sync progress and product statuses in Google Merchant Center', ui: true };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default function SyncDashboard(props: ComponentProps) {
  const [view, setView] = useState<DashboardView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const fetchRef = useRef(props.fetch);
  fetchRef.current = props.fetch;

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setInterval> | undefined;

    const poll = () => {
      callRoute<DashboardView>(fetchRef.current, 'sync')
        .then((next) => {
          if (!alive) return;
          setView(next);
          setNow(Date.now());
          setError(null);
        })
        .catch((e) => alive && setError(messageOf(e)));
    };
    const stop = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const sync = () => {
      stop();
      if (document.visibilityState !== 'visible') return;
      poll();
      timer = setInterval(poll, POLL_MS);
    };

    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      alive = false;
      stop();
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);

  if (!view) {
    return (
      <Root>
        {error ? (
          <>
            <swell-status type="danger">{error}</swell-status>
            <div>
              <swell-button variant="secondary" {...click(() => location.reload())}>
                Reload
              </swell-button>
            </div>
          </>
        ) : (
          <Muted role="status">Loading…</Muted>
        )}
      </Root>
    );
  }

  const model = dashboardModel(view, now);

  return (
    <Root>
      {model.banner && <swell-status {...status(model.banner.tone)}>{model.banner.text}</swell-status>}
      {error && <swell-status type="danger">{error}</swell-status>}
      {model.stopped.map((text) => (
        <swell-status key={text} type="warning">
          {text}
        </swell-status>
      ))}

      {model.account && (
        <swell-card>
          <Stack gap={12}>
            <swell-text type="subheading">{model.account.title}</swell-text>
            <swell-status type="warning">{model.account.lead}</swell-status>
            <Stack as="ul" gap={12}>
              {model.account.rows.map((row, i) => (
                <li key={i}>
                  <Stack gap={4}>
                    <swell-text type="strong">{row.title}</swell-text>
                    {row.meta && <Muted>{row.meta}</Muted>}
                    {row.action && <swell-text>{row.action}</swell-text>}
                    {row.documentation && <ExternalLink href={row.documentation}>Google help</ExternalLink>}
                  </Stack>
                </li>
              ))}
            </Stack>
            {model.account.merchantUrl && <ExternalLink href={model.account.merchantUrl}>Open Merchant Center</ExternalLink>}
          </Stack>
        </swell-card>
      )}

      <swell-card>
        <Stack gap={12}>
          <div class="gmc-stats">
            {model.stats.map((stat) => (
              <Stat key={stat.key} label={stat.label} value={stat.value} tone={stat.tone} />
            ))}
          </div>
          {model.refreshedText && <Muted>{model.refreshedText}</Muted>}
          {model.queueText && <Muted>{model.queueText}</Muted>}
          {model.progress.map((line) => (
            <Progress key={line.label} {...line} />
          ))}
        </Stack>
      </swell-card>

      {model.issues.length > 0 && (
        <swell-card>
          <Stack gap={12}>
            <swell-text type="subheading">Top issues</swell-text>
            <Stack as="ul" gap={16} divided>
              {model.issues.map((issue) => (
                <li key={issue.key}>
                  <Stack gap={4}>
                    <div class="gmc-row">
                      <swell-badge {...badge(issue.severity.tone)}>{issue.severity.label}</swell-badge>
                      <swell-text type="strong">{issue.description}</swell-text>
                    </div>
                    <Muted>{issue.sampleText}</Muted>
                    {issue.documentation && <ExternalLink href={issue.documentation}>Google help</ExternalLink>}
                  </Stack>
                </li>
              ))}
            </Stack>
          </Stack>
        </swell-card>
      )}
    </Root>
  );
}
